import { describe, expect, it } from "vitest";
import { linkEmbed, parseLink } from "@/modules/materials/links";
import { RESUME_INTERVAL_MS, browserStorage, clearResume, embedUrlAt, loadResume, resumeKey, saveResume, type ResumeStorage } from "@/lib/video-resume";

// 영상 이어보기(ADR 0018 5절): 저장소 접근은 모두 try/catch, 키는 학생 id와 첨부 id, 끝 5초 안이면 지운다.

function memoryStorage(initial: Record<string, string> = {}): ResumeStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

/** 모든 접근이 던지는 저장소(사생활 보호 모드·용량 초과·정책으로 막힌 브라우저). */
const brokenStorage: ResumeStorage = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
  removeItem: () => {
    throw new Error("SecurityError");
  },
};

const STUDENT = "11111111-1111-4111-8111-111111111111";
const FILE = "22222222-2222-4222-8222-222222222222";
const KEY = resumeKey(STUDENT, FILE);

describe("resumeKey", () => {
  it("학생 id와 첨부 id로 만든다(기기를 나눠 쓰는 학생끼리 위치가 섞이지 않는다)", () => {
    expect(KEY).toBe(`classroom.video.${STUDENT}.${FILE}`);
    expect(resumeKey("other", FILE)).not.toBe(KEY);
    expect(resumeKey(STUDENT, "other")).not.toBe(KEY);
  });
});

describe("저장 간격", () => {
  it("5초다", () => {
    expect(RESUME_INTERVAL_MS).toBe(5000);
  });
});

describe("saveResume · loadResume", () => {
  it("초 단위 정수를 쓰고 그대로 읽는다", () => {
    const storage = memoryStorage();
    saveResume(storage, KEY, 83.9, 600);
    expect(storage.data.get(KEY)).toBe("83");
    expect(loadResume(storage, KEY)).toBe(83);
  });

  it("끝에서 5초 안이면 위치 대신 기록을 지운다(다 본 영상은 처음부터)", () => {
    const storage = memoryStorage({ [KEY]: "300" });
    saveResume(storage, KEY, 594.9, 600); // 600-5=595 미만: 아직 저장
    expect(loadResume(storage, KEY)).toBe(594);
    saveResume(storage, KEY, 595, 600);
    expect(storage.data.has(KEY)).toBe(false);
  });

  it("길이를 모르면(0·NaN) 끝 판정은 하지 않는다", () => {
    const storage = memoryStorage();
    saveResume(storage, KEY, 120, 0);
    expect(loadResume(storage, KEY)).toBe(120);
    saveResume(storage, KEY, 130, Number.NaN);
    expect(loadResume(storage, KEY)).toBe(130);
  });

  it("처음 몇 초는 쓰지도 지우지도 않는다(이어보기로 옮기기 직전의 0초가 기록을 지우면 안 된다)", () => {
    const storage = memoryStorage({ [KEY]: "200" });
    saveResume(storage, KEY, 0, 600);
    saveResume(storage, KEY, 2.9, 600);
    expect(loadResume(storage, KEY)).toBe(200);
    expect(loadResume(memoryStorage(), KEY)).toBeNull();
  });

  it("숫자가 아닌 시각은 쓰지 않는다", () => {
    const storage = memoryStorage();
    saveResume(storage, KEY, Number.NaN, 600);
    saveResume(storage, KEY, Number.POSITIVE_INFINITY, 600);
    expect(storage.data.size).toBe(0);
  });

  it("손상된 값(숫자 아님·음수·너무 큰 값)은 없는 것으로 읽는다", () => {
    for (const raw of ["abc", "", "-5", "1e999", "999999999", "NaN"]) expect(loadResume(memoryStorage({ [KEY]: raw }), KEY), raw).toBeNull();
  });

  it("clearResume은 그 키만 지운다", () => {
    const other = resumeKey(STUDENT, "other-file");
    const storage = memoryStorage({ [KEY]: "100", [other]: "50" });
    clearResume(storage, KEY);
    expect(storage.data.has(KEY)).toBe(false);
    expect(loadResume(storage, other)).toBe(50);
  });
});

describe("저장소가 막혀 있어도 던지지 않는다", () => {
  it("저장소 자체가 없을 때(null)", () => {
    expect(() => saveResume(null, KEY, 100, 600)).not.toThrow();
    expect(() => clearResume(null, KEY)).not.toThrow();
    expect(loadResume(null, KEY)).toBeNull();
  });

  it("읽기·쓰기·지우기가 모두 던질 때", () => {
    expect(() => saveResume(brokenStorage, KEY, 100, 600)).not.toThrow();
    expect(() => saveResume(brokenStorage, KEY, 599, 600)).not.toThrow(); // 끝 판정의 removeItem도 던진다
    expect(() => clearResume(brokenStorage, KEY)).not.toThrow();
    expect(loadResume(brokenStorage, KEY)).toBeNull();
  });

  it("window.localStorage 접근이 던지면 browserStorage는 null", () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        get localStorage(): Storage {
          throw new Error("SecurityError");
        },
      },
    });
    try {
      expect(browserStorage()).toBeNull();
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe("embedUrlAt: 서버가 만든 임베드 주소에 이어볼 위치만 더한다", () => {
  const YT = "dQw4w9WgXcQ";
  const youtube = linkEmbed(parseLink(`https://youtu.be/${YT}`)).embedUrl;
  const vimeo = linkEmbed(parseLink("https://vimeo.com/123456789/abcdef1234")).embedUrl;

  it("서버의 임베드 주소: 유튜브는 nocookie·rel=0·enablejsapi=1·playsinline=1, Vimeo는 player 호스트·dnt=1", () => {
    expect(youtube).toBe(`https://www.youtube-nocookie.com/embed/${YT}?rel=0&enablejsapi=1&playsinline=1`);
    expect(vimeo).toBe("https://player.vimeo.com/video/123456789?h=abcdef1234&dnt=1");
  });

  it("위치도 origin도 없으면 주소 그대로", () => {
    expect(embedUrlAt(youtube, "youtube", null)).toBe(youtube);
    expect(embedUrlAt(vimeo, "vimeo", null)).toBe(vimeo);
  });

  it("유튜브: start(정수 초)와 origin 쿼리를 더하고 호스트·rel=0·enablejsapi는 그대로", () => {
    const url = new URL(embedUrlAt(youtube, "youtube", 83.7, "https://classroom.example"));
    expect(url.origin).toBe("https://www.youtube-nocookie.com");
    expect(url.pathname).toBe(`/embed/${YT}`);
    expect(url.searchParams.get("rel")).toBe("0");
    expect(url.searchParams.get("enablejsapi")).toBe("1");
    expect(url.searchParams.get("start")).toBe("83");
    expect(url.searchParams.get("origin")).toBe("https://classroom.example");
  });

  it("유튜브: 이어볼 위치가 없어도 origin은 붙는다(위치 메시지를 받으려면 필요하다)", () => {
    const url = new URL(embedUrlAt(youtube, "youtube", null, "https://classroom.example"));
    expect(url.searchParams.has("start")).toBe(false);
    expect(url.searchParams.get("origin")).toBe("https://classroom.example");
  });

  it("Vimeo: #t=<초>s 해시를 더하고 호스트·h·dnt는 그대로(origin은 쓰지 않는다)", () => {
    const url = new URL(embedUrlAt(vimeo, "vimeo", 95, "https://classroom.example"));
    expect(url.origin).toBe("https://player.vimeo.com");
    expect(url.pathname).toBe("/video/123456789");
    expect(url.searchParams.get("h")).toBe("abcdef1234");
    expect(url.searchParams.get("dnt")).toBe("1");
    expect(url.searchParams.has("origin")).toBe(false);
    expect(url.hash).toBe("#t=95s");
  });
});
