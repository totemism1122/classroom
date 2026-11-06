import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIMEO_ORIGIN, YOUTUBE_ORIGIN, isSeconds, parseVimeoMessage, parseYouTubeMessage } from "@/lib/video-messages";
import { trackVimeo, trackYouTube } from "@/lib/video-players";
import { resumeKey, type ResumeStorage } from "@/lib/video-resume";

// 영상 이어보기의 postMessage 처리(ADR 0018 5절, ADR 0019): 보낸 곳(origin·source) 확인, 값 검증, 5초 저장, 외부 스크립트 없음.

describe("메시지 해석", () => {
  it("isSeconds: 유한한 0 이상 24시간 이하의 숫자만", () => {
    for (const ok of [0, 1.5, 86_400]) expect(isSeconds(ok), String(ok)).toBe(true);
    for (const bad of [-1, 86_401, Number.NaN, Number.POSITIVE_INFINITY, "5", null, undefined, {}]) expect(isSeconds(bad), String(bad)).toBe(false);
  });

  it("유튜브 infoDelivery: currentTime·duration·playerState를 값마다 검사해 받는다", () => {
    const message = (info: unknown) => JSON.stringify({ event: "infoDelivery", info });
    expect(parseYouTubeMessage(message({ currentTime: 42.5, duration: 600, playerState: 1 }))).toEqual({ time: 42.5, duration: 600, state: 1 });
    expect(parseYouTubeMessage(message({ currentTime: "42", duration: 600 }))).toEqual({ duration: 600 }); // 틀린 필드만 버린다
    expect(parseYouTubeMessage(message({ currentTime: -3, duration: Number.NaN, playerState: 9 }))).toBeNull();
    expect(parseYouTubeMessage(message(null))).toBeNull();
    expect(parseYouTubeMessage(message("x"))).toBeNull();
  });

  it("유튜브 onStateChange: info가 상태 숫자일 때만", () => {
    expect(parseYouTubeMessage(JSON.stringify({ event: "onStateChange", info: 2 }))).toEqual({ state: 2 });
    expect(parseYouTubeMessage(JSON.stringify({ event: "onStateChange", info: "2" }))).toBeNull();
    expect(parseYouTubeMessage(JSON.stringify({ event: "onStateChange", info: 99 }))).toBeNull();
  });

  it("JSON이 아니거나 객체가 아니거나 모르는 이벤트나 너무 큰 메시지는 무시한다", () => {
    for (const data of ["not json", "[1,2]", "null", "5", JSON.stringify({ event: "other" }), { event: "infoDelivery" }, undefined, "x".repeat(10_001)]) {
      expect(parseYouTubeMessage(data), String(data).slice(0, 20)).toBeNull();
      expect(parseVimeoMessage(data), String(data).slice(0, 20)).toBeNull();
    }
  });

  // 실제 Vimeo 플레이어(2026-11-07 관찰, #84): 보낸 쪽이 객체로 말하면 객체로 `timeupdate`·`pause`·`ended`를, 문자열로 말하면 문자열로 옛 이름(`playProgress`·`finish`)을 보낸다.
  // `ready`만 항상 문자열이다. timeupdate·pause·ended의 data는 `{ seconds, percent, duration }`이다.
  it("Vimeo: 객체 메시지(timeupdate·pause·ended)와 문자열 ready를 받는다", () => {
    expect(parseVimeoMessage(JSON.stringify({ event: "ready" }))).toEqual({ kind: "ready" });
    expect(parseVimeoMessage({ event: "pause", data: { seconds: 8.083, percent: 0.131, duration: 61.853 } })).toEqual({ kind: "pause" });
    expect(parseVimeoMessage({ event: "ended", data: { seconds: 9, percent: 1, duration: 9 } })).toEqual({ kind: "ended" });
    expect(parseVimeoMessage({ event: "timeupdate", data: { seconds: 77.4, duration: 600, percent: 0.1 } })).toEqual({ kind: "timeupdate", seconds: 77.4, duration: 600 });
    expect(parseVimeoMessage({ event: "timeupdate", data: { seconds: 0.005, percent: 0.001, duration: 9 } })).toEqual({ kind: "timeupdate", seconds: 0.005, duration: 9 });
    expect(parseVimeoMessage({ event: "timeupdate", data: { seconds: "77" } })).toBeNull();
    expect(parseVimeoMessage({ event: "timeupdate", data: { seconds: -1 } })).toBeNull();
    expect(parseVimeoMessage({ event: "timeupdate" })).toBeNull();
  });

  it("Vimeo: 문자열로 온 같은 메시지도 받고(10,000자 상한), 모르는 이벤트·배열·함수는 무시하며, 객체는 직렬화하지 않고 필요한 필드만 읽는다", () => {
    expect(parseVimeoMessage(JSON.stringify({ event: "timeupdate", data: { seconds: 77.4, duration: 600 } }))).toEqual({ kind: "timeupdate", seconds: 77.4, duration: 600 });
    expect(parseVimeoMessage({ event: "playProgress", data: { seconds: 5, duration: 60 } })).toBeNull(); // 문자열 모드의 옛 이름: 우리는 객체로만 말하므로 오지 않는다
    expect(parseVimeoMessage({ event: "loaded", data: { id: 76979871 } })).toBeNull();
    expect(parseVimeoMessage([{ event: "ended" }])).toBeNull();
    expect(parseVimeoMessage(() => ({ event: "ended" }))).toBeNull();
    expect(parseVimeoMessage("x".repeat(10_001))).toBeNull();
    expect(parseVimeoMessage(JSON.stringify({ event: "ended", padding: "x".repeat(10_000) }))).toBeNull();
    // 큰 값이 실려 와도 event·data만 읽으므로 지연이 없다(JSON으로 바꾸면 20MB Uint8Array가 수 초 걸렸다)
    const started = performance.now();
    expect(parseVimeoMessage({ event: "timeupdate", data: { seconds: 5, duration: 60 }, padding: new Uint8Array(20_000_000) })).toEqual({ kind: "timeupdate", seconds: 5, duration: 60 });
    expect(performance.now() - started).toBeLessThan(500);
    const cyclic: Record<string, unknown> = { event: "ended" };
    cyclic.self = cyclic; // 구조화 복제는 순환도 보존하지만 순회하지 않으므로 상관없다
    expect(parseVimeoMessage(cyclic)).toEqual({ kind: "ended" });
  });

  it("유튜브는 문자열 메시지만 받는다(객체로 오면 무시)", () => {
    expect(parseYouTubeMessage({ event: "infoDelivery", info: { currentTime: 5 } })).toBeNull();
  });
});

// ---- 추적기: window·iframe을 흉내 낸다 ----
type FakeWindow = EventTarget;
const contentWindow = { posted: [] as { data: unknown; origin: string }[], postMessage(data: unknown, origin: string) { this.posted.push({ data, origin }); } };
const otherWindow = { postMessage() {} };
const iframe = Object.assign(new EventTarget(), { contentWindow }) as unknown as HTMLIFrameElement;

function memoryStorage() {
  const data = new Map<string, string>();
  const storage: ResumeStorage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  return { data, storage };
}

const KEY = resumeKey("student-1", "file-1");
let win: FakeWindow;

/** window에 message 이벤트를 보낸다. */
function deliver(from: { origin: string; source: unknown; data: unknown }) {
  win.dispatchEvent(Object.assign(new Event("message"), from));
}
const fromYouTube = (info: unknown, extra: Partial<{ origin: string; source: unknown }> = {}) =>
  deliver({ origin: YOUTUBE_ORIGIN, source: contentWindow, ...extra, data: JSON.stringify({ event: "infoDelivery", info }) });

beforeEach(() => {
  vi.useFakeTimers();
  win = new EventTarget();
  vi.stubGlobal("window", win);
  contentWindow.posted.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("trackYouTube", () => {
  it("인사(listening)를 유튜브 origin으로만 보내고, 재생 중 5초마다 위치를 쓴다", () => {
    const { data, storage } = memoryStorage();
    const stop = trackYouTube(iframe, { storage, key: KEY });
    expect(contentWindow.posted.length).toBeGreaterThan(0);
    for (const sent of contentWindow.posted) expect(sent.origin).toBe(YOUTUBE_ORIGIN);
    expect(JSON.parse(contentWindow.posted[0].data as string)).toEqual({ event: "listening", id: 1, channel: "widget" });

    fromYouTube({ currentTime: 42.8, duration: 600, playerState: 1 });
    expect(data.has(KEY)).toBe(false); // 간격 전에는 쓰지 않는다
    vi.advanceTimersByTime(5_000);
    expect(data.get(KEY)).toBe("42");
    fromYouTube({ currentTime: 50.2 });
    vi.advanceTimersByTime(5_000);
    expect(data.get(KEY)).toBe("50");
    stop();
  });

  it("origin이 다르거나 이 iframe이 보낸 것이 아니면 무시한다(같은 창의 위조 메시지 포함)", () => {
    const { data, storage } = memoryStorage();
    const stop = trackYouTube(iframe, { storage, key: KEY });
    fromYouTube({ currentTime: 500, playerState: 1 }, { origin: "https://www.youtube.com" });
    fromYouTube({ currentTime: 500, playerState: 1 }, { origin: "https://evil.example" });
    fromYouTube({ currentTime: 500, playerState: 1 }, { origin: "https://localhost:3000", source: win });
    fromYouTube({ currentTime: 500, playerState: 1 }, { source: otherWindow });
    vi.advanceTimersByTime(10_000);
    expect(data.size).toBe(0);
    fromYouTube({ currentTime: 12, playerState: 1 });
    vi.advanceTimersByTime(5_000);
    expect(data.get(KEY)).toBe("12");
    stop();
  });

  it("숫자가 아닌 값은 받지 않는다", () => {
    const { data, storage } = memoryStorage();
    const stop = trackYouTube(iframe, { storage, key: KEY });
    fromYouTube({ currentTime: "999", playerState: 1 });
    fromYouTube({ currentTime: Number.NaN, playerState: 1 });
    vi.advanceTimersByTime(10_000);
    expect(data.size).toBe(0);
    stop();
  });

  it("재생 중이 아니면 간격 저장을 하지 않고, 일시정지·끝에서는 쓴다(끝 5초 안이면 지운다)", () => {
    const { data, storage } = memoryStorage();
    const stop = trackYouTube(iframe, { storage, key: KEY });
    fromYouTube({ currentTime: 30, duration: 600, playerState: 2 }); // 일시정지로 바뀌는 순간 쓴다
    expect(data.get(KEY)).toBe("30");
    fromYouTube({ currentTime: 99 });
    vi.advanceTimersByTime(10_000);
    expect(data.get(KEY)).toBe("30"); // 일시정지 중에는 간격 저장이 없다
    fromYouTube({ currentTime: 598, playerState: 0 }); // 끝
    expect(data.has(KEY)).toBe(false);
    stop();
  });

  it("위치를 받기 전에는 쓰지 않고, 멈추면 더는 받지 않는다", () => {
    const { data, storage } = memoryStorage();
    data.set(KEY, "200");
    const stop = trackYouTube(iframe, { storage, key: KEY });
    vi.advanceTimersByTime(10_000);
    expect(data.get(KEY)).toBe("200");
    stop();
    fromYouTube({ currentTime: 300, playerState: 1 });
    vi.advanceTimersByTime(10_000);
    expect(data.get(KEY)).toBe("200");
  });

  it("응답이 없어도 인사는 제한된 횟수만 되풀이한다", () => {
    const { storage } = memoryStorage();
    const stop = trackYouTube(iframe, { storage, key: KEY });
    vi.advanceTimersByTime(120_000);
    const count = contentWindow.posted.length;
    vi.advanceTimersByTime(120_000);
    expect(contentWindow.posted.length).toBe(count);
    expect(count).toBeLessThan(200);
    stop();
  });
});

describe("trackVimeo", () => {
  // 실제 플레이어처럼 답한다(#84, 2026-11-07 관찰): 마지막으로 받은 메시지가 객체면 객체로(timeupdate·pause·ended), 문자열이면 문자열로 옛 이름(playProgress·finish)으로 답한다. ready는 항상 문자열.
  const LEGACY_NAMES: Record<string, string> = { timeupdate: "playProgress", ended: "finish" };
  const fromVimeo = (event: string, data?: unknown, extra: Partial<{ origin: string; source: unknown }> = {}) => {
    const lastReceived = contentWindow.posted.at(-1)?.data;
    const message =
      event === "ready" || typeof lastReceived === "string"
        ? JSON.stringify({ event: typeof lastReceived === "string" ? (LEGACY_NAMES[event] ?? event) : event, data })
        : { event, data };
    deliver({ origin: VIMEO_ORIGIN, source: contentWindow, ...extra, data: message });
  };

  it("구독 메시지를 객체로, Vimeo origin으로만 보내고, timeupdate는 5초 간격으로 쓴다(첫 이벤트는 바로)", () => {
    const { data, storage } = memoryStorage();
    const stop = trackVimeo(iframe, { storage, key: KEY });
    // 문자열로 보내면 플레이어가 옛 이름(playProgress·finish)으로 답해 저장이 되지 않았다(#84). 공식 SDK처럼 객체로 보낸다.
    const sent = contentWindow.posted.map((p) => p.data);
    for (const message of sent) expect(typeof message).toBe("object");
    const subscribed = new Set(sent.map((message) => (message as { value: string }).value));
    expect([...subscribed].sort()).toEqual(["ended", "pause", "timeupdate"]); // finish(옛 이름)를 되살리지 않는다
    for (const message of sent) expect(message).toEqual({ method: "addEventListener", value: expect.any(String) });
    for (const p of contentWindow.posted) expect(p.origin).toBe(VIMEO_ORIGIN);

    fromVimeo("timeupdate", { seconds: 77.4, duration: 600 });
    expect(data.get(KEY)).toBe("77");
    fromVimeo("timeupdate", { seconds: 80, duration: 600 });
    expect(data.get(KEY)).toBe("77");
    vi.advanceTimersByTime(5_000);
    fromVimeo("timeupdate", { seconds: 90, duration: 600 });
    expect(data.get(KEY)).toBe("90");
    stop();
  });

  it("pause에서 마지막 위치를 쓰고, ended에서 지우며 그 뒤 떠나도 예전 위치를 되살리지 않는다", () => {
    const { data, storage } = memoryStorage();
    const stop = trackVimeo(iframe, { storage, key: KEY });
    fromVimeo("timeupdate", { seconds: 20, duration: 600 });
    fromVimeo("timeupdate", { seconds: 33, duration: 600 }); // 간격 안: 아직 쓰지 않았다
    fromVimeo("pause");
    expect(data.get(KEY)).toBe("33");
    fromVimeo("ended");
    expect(data.has(KEY)).toBe(false);
    stop();
    expect(data.has(KEY)).toBe(false);
  });

  // 시드 기본 영상(61.853초)은 반복 재생이라 ended가 오지 않는다(실제 플레이어 관찰). 끝 5초 경로만 기록을 지운다.
  it("끝 5초 안(58초/61.853초)에서는 기록을 지우고 pause·정리에서도 되살리지 않으며, ended 없이 한 바퀴 돌면 다음 바퀴 3초 뒤부터 다시 쓴다", () => {
    const { data, storage } = memoryStorage();
    data.set(KEY, "30");
    const stop = trackVimeo(iframe, { storage, key: KEY });
    fromVimeo("timeupdate", { seconds: 58, duration: 61.853, percent: 0.94 });
    expect(data.has(KEY)).toBe(false);
    fromVimeo("pause", { seconds: 58, duration: 61.853, percent: 0.94 });
    expect(data.has(KEY)).toBe(false);
    stop();
    expect(data.has(KEY)).toBe(false);

    // 반복 재생: 한 바퀴 돌아 처음으로 간다. 처음 3초는 쓰지 않고, 그 뒤 간격마다 다시 쓴다.
    const again = trackVimeo(iframe, { storage, key: KEY });
    fromVimeo("timeupdate", { seconds: 61.8, duration: 61.853 });
    fromVimeo("timeupdate", { seconds: 0.2, duration: 61.853 });
    expect(data.has(KEY)).toBe(false);
    vi.advanceTimersByTime(5_000);
    fromVimeo("timeupdate", { seconds: 5.2, duration: 61.853 });
    expect(data.get(KEY)).toBe("5");
    again();
  });

  it("origin·source가 다르거나 값이 숫자가 아니면 무시한다", () => {
    const { data, storage } = memoryStorage();
    const stop = trackVimeo(iframe, { storage, key: KEY });
    fromVimeo("timeupdate", { seconds: 500, duration: 600 }, { origin: "https://vimeo.com" });
    fromVimeo("timeupdate", { seconds: 500, duration: 600 }, { source: otherWindow });
    fromVimeo("timeupdate", { seconds: "500", duration: 600 });
    stop();
    expect(data.size).toBe(0);
  });

  it("ready를 받으면 구독을 다시 보낸다", () => {
    const { storage } = memoryStorage();
    const stop = trackVimeo(iframe, { storage, key: KEY });
    const before = contentWindow.posted.length;
    fromVimeo("ready");
    expect(contentWindow.posted.length).toBeGreaterThan(before);
    stop();
  });
});

describe("외부 스크립트", () => {
  it("영상 모듈은 SDK 스크립트를 만들거나 외부 주소를 쓰지 않는다", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(import.meta.dirname, "..", "..");
    for (const file of ["src/lib/video-players.ts", "src/lib/video-messages.ts", "src/components/materials/video-embed.tsx"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).not.toMatch(/createElement\(\s*["']script["']\)|iframe_api|player\.js|\.nonce\b/);
    }
  });
});
