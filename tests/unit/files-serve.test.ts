import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FILE_CSP, contentDisposition, fileResponse, sanitizeFileName } from "@/modules/files/serve";
import { isEntryStorageKey, isStorageKey, newEntryStorageKey, newStorageKey, pathForKey } from "@/modules/files/storage";

describe("파일 이름 정리·Content-Disposition", () => {
  it("경로 구분자·제어 문자·글자 방향 조작 문자를 지운다", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("....etcpasswd");
    expect(sanitizeFileName("a\\b/c.pdf")).toBe("abc.pdf");
    expect(sanitizeFileName("a\r\nb\0c.pdf")).toBe("abc.pdf");
    expect(sanitizeFileName("무해‮fdp.exe")).toBe("무해fdp.exe");
  });

  it("비거나 점뿐인 이름은 file, 너무 긴 이름은 200자로 자른다", () => {
    expect(sanitizeFileName("   ")).toBe("file");
    expect(sanitizeFileName("..")).toBe("file");
    expect(sanitizeFileName("가".repeat(500))).toHaveLength(200);
  });

  it("긴 이름을 자를 때 확장자를 남긴다 (코드 포인트 200자, 서로게이트 쌍을 가르지 않는다)", () => {
    const long = sanitizeFileName(`${"가".repeat(300)}.pdf`);
    expect(long.endsWith(".pdf")).toBe(true);
    expect(Array.from(long)).toHaveLength(200);
    const emoji = sanitizeFileName(`${"😀".repeat(300)}.docx`);
    expect(emoji.endsWith(".docx")).toBe(true);
    expect(Array.from(emoji)).toHaveLength(200);
    expect(() => contentDisposition(false, emoji)).not.toThrow(); // 한쪽만 잘린 서로게이트가 있으면 URIError
    expect(sanitizeFileName(`${"a".repeat(300)}.${"x".repeat(40)}`)).toHaveLength(200); // 긴 "확장자"는 확장자로 치지 않고 그냥 자른다
    expect(sanitizeFileName("정상 이름.pdf")).toBe("정상 이름.pdf");
  });

  it("pdf는 inline, 그 밖은 attachment이고 이름은 RFC 5987(filename*)로 인코딩한다", () => {
    expect(contentDisposition(true, "수학 1주차.pdf")).toBe(
      `inline; filename="__ 1__.pdf"; filename*=UTF-8''%EC%88%98%ED%95%99%201%EC%A3%BC%EC%B0%A8.pdf`,
    );
    expect(contentDisposition(false, "a.docx")).toBe(`attachment; filename="a.docx"; filename*=UTF-8''a.docx`);
  });

  it("따옴표·퍼센트·작은따옴표·괄호가 헤더 구조를 깨지 못한다", () => {
    const header = contentDisposition(false, `x"; filename="evil.exe'(1)*%.pdf`);
    expect(header).toBe(`attachment; filename="x_; filename=_evil.exe'(1)*_.pdf"; filename*=UTF-8''x%22%3B%20filename%3D%22evil.exe%27%281%29%2A%25.pdf`);
    expect(header).toMatch(/^attachment; filename="[^"]*"; filename\*=UTF-8''[A-Za-z0-9.%_-]*$/); // 따옴표 문자열이 하나로 닫히고 인코딩 부분에 특수문자가 없다
  });

  it("개행으로 헤더를 쪼갤 수 없다", () => {
    expect(contentDisposition(false, "a\r\nSet-Cookie: x=1.pdf")).not.toMatch(/[\r\n]/);
  });
});

describe("저장 키", () => {
  it("서버가 만든 키는 형식을 통과하고 서로 다르다", () => {
    const a = newStorageKey();
    expect(isStorageKey(a)).toBe(true);
    expect(a).not.toBe(newStorageKey());
    expect(a.slice(0, 2)).toBe(a.slice(3, 5)); // 폴더는 uuid 앞 두 글자
  });

  it.each(["../etc/passwd", "ab/../../x", "/abs/path", "ab/ab123456-1234-1234-1234-123456789012/../x", "ab\\ab123456-1234-1234-1234-123456789012", "", "ab/AB123456-1234-1234-1234-123456789012", "ab/x.pdf"])(
    "키 형식이 아니면 거부한다: %s",
    (key) => {
      expect(isStorageKey(key)).toBe(false);
      expect(() => pathForKey(key)).toThrow();
    },
  );
});

describe("학생 첨부 저장 키 (entry/<ab>/<uuid>)", () => {
  it("서버가 만든 키는 첨부 키 형식이고 교수 자료 키 형식이 아니다", () => {
    const key = newEntryStorageKey();
    expect(isEntryStorageKey(key)).toBe(true);
    expect(isStorageKey(key)).toBe(false);
    expect(isEntryStorageKey(newStorageKey())).toBe(false);
    expect(key.split("/")[1]).toBe(key.split("/")[2].slice(0, 2));
  });

  it.each(["entry/../etc/passwd", "entry/ab/../x", "/entry/ab/ab123456-1234-1234-1234-123456789012", "entry/ab/x.png", "entry//ab123456-1234-1234-1234-123456789012", "entry/AB/AB123456-1234-1234-1234-123456789012", "entry/ab/ab123456-1234-1234-1234-123456789012/x"])(
    "키 형식이 아니면 거부한다: %s",
    (key) => {
      expect(isEntryStorageKey(key)).toBe(false);
      expect(() => pathForKey(key)).toThrow();
    },
  );
});

describe("fileResponse", () => {
  const dir = mkdtempSync(join(tmpdir(), "classroom-files-"));
  const key = newStorageKey();
  const bytes = Buffer.from("0123456789".repeat(10)); // 100바이트

  beforeAll(() => {
    vi.stubEnv("FILES_DIR", dir);
    mkdirSync(join(dir, key.slice(0, 2)), { recursive: true });
    writeFileSync(pathForKey(key), bytes);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (file: { mime: string; name?: string }, range?: string) =>
    fileResponse(new Request("https://school.test/f", { headers: range ? { range } : {} }), { storageKey: key, mime: file.mime, name: file.name ?? "자료.pdf" });

  it("200: 서버가 정한 Content-Type과 보안 헤더 전부가 붙는다", async () => {
    const res = await get({ mime: "application/pdf" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(FILE_CSP).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("private");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-length")).toBe("100");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename=/);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
  });

  it.each([
    ["application/pdf", "inline"],
    ["image/png", "inline"],
    ["image/jpeg", "inline"],
    ["image/webp", "inline"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "attachment"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "attachment"],
    ["application/x-hwp", "attachment"],
    ["application/vnd.hancom.hwpx", "attachment"],
  ])("%s는 %s", async (mime, disposition) => {
    const res = await get({ mime });
    expect(res.headers.get("content-type")).toBe(mime);
    expect(res.headers.get("content-disposition")).toMatch(new RegExp(`^${disposition};`));
    await res.arrayBuffer();
  });

  it.each(["text/html", "image/svg+xml", "application/javascript", "text/javascript", "application/xhtml+xml", ""])(
    "DB에 허용 표 밖의 mime(%s)이 있어도 그대로 내보내지 않고 octet-stream attachment로 보낸다",
    async (mime) => {
      const res = await get({ mime });
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      await res.arrayBuffer();
    },
  );

  it("206: 요청한 범위만, Content-Range와 길이를 정확히 보낸다", async () => {
    const res = await get({ mime: "application/pdf" }, "bytes=10-19");
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(res.headers.get("content-length")).toBe("10");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(FILE_CSP);
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe("0123456789");
    const tail = await get({ mime: "application/pdf" }, "bytes=-5");
    expect(tail.headers.get("content-range")).toBe("bytes 95-99/100");
    expect(Buffer.from(await tail.arrayBuffer()).toString()).toBe("56789");
  });

  it("416: 범위가 파일 밖이면 Content-Range: bytes */크기", async () => {
    const res = await get({ mime: "application/pdf" }, "bytes=100-");
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */100");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await res.json()).error.code).toBe("range_not_satisfiable");
  });

  it("디스크에 파일이 없으면 404 (DB 행만 남은 경우)", async () => {
    await expect(
      fileResponse(new Request("https://school.test/f"), { storageKey: newStorageKey(), mime: "application/pdf", name: "x.pdf" }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
