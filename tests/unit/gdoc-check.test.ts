import { describe, expect, it, vi } from "vitest";
import { checkGdocPublic, GDOC_CHECK_TIMEOUT_MS, type HeadFetch } from "@/modules/materials/gdoc-check";
import { gdocPreviewUrl, type GdocRef } from "@/modules/materials/links";

// 구글 문서 공개 검사(이슈 #49, ADR 0018 4절). 호스트·경로는 서버가 만들고, HEAD 한 번, 리다이렉트는 따라가지 않고, 5초 제한.
const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aBcD";
const ref: GdocRef = { docKind: "document", docId: ID };

const respond = (status: number): HeadFetch => vi.fn(async () => ({ status }));

describe("checkGdocPublic: 응답 → 공개 여부", () => {
  it("200이면 공개(true)", async () => {
    expect(await checkGdocPublic(ref, { fetch: respond(200) })).toBe(true);
  });

  it.each([301, 302, 303, 307, 308])("%i 리다이렉트(로그인 화면으로 가는 비공개 문서)면 false", async (status) => {
    expect(await checkGdocPublic(ref, { fetch: respond(status) })).toBe(false);
  });

  it.each([401, 403, 404])("%i이면 false", async (status) => {
    expect(await checkGdocPublic(ref, { fetch: respond(status) })).toBe(false);
  });

  it.each([204, 400, 429, 500, 502, 503])("%i은 판정할 수 없으므로 null(저장은 허용, 교사에게 확인 안내)", async (status) => {
    expect(await checkGdocPublic(ref, { fetch: respond(status) })).toBeNull();
  });

  it("네트워크 오류는 null", async () => {
    const failing: HeadFetch = async () => {
      throw new TypeError("fetch failed");
    };
    expect(await checkGdocPublic(ref, { fetch: failing })).toBeNull();
  });

  it("시간 초과(중단 신호)는 null이고, 기본 제한은 5초다", async () => {
    expect(GDOC_CHECK_TIMEOUT_MS).toBe(5000);
    const hanging: HeadFetch = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    expect(await checkGdocPublic(ref, { fetch: hanging, timeoutMs: 20 })).toBeNull();
  });
});

describe("checkGdocPublic: 보내는 요청", () => {
  it("HEAD 한 번, 고정 호스트 docs.google.com의 /preview, 리다이렉트 미추적, 중단 신호 포함", async () => {
    const fetchMock = vi.fn<HeadFetch>(async () => ({ status: 200 }));
    await checkGdocPublic({ docKind: "spreadsheets", docId: ID }, { fetch: fetchMock });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://docs.google.com/spreadsheets/d/${ID}/preview`);
    expect(init).toMatchObject({ method: "HEAD", redirect: "manual", cache: "no-store" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("기본 fetch는 전역 fetch(시험이 바꿔 끼울 수 있다)", async () => {
    const globalFetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", globalFetch);
    try {
      expect(await checkGdocPublic(ref)).toBe(true);
      expect(globalFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("이미 파싱된 값이어도 ID·종류를 다시 검사해, 호스트·경로·쿼리를 바꿀 수 있는 값은 요청을 만들지 못한다 (SSRF)", async () => {
    const fetchMock = vi.fn<HeadFetch>(async () => ({ status: 200 }));
    for (const bad of [
      { docKind: "document", docId: "../../../etc/passwd" },
      { docKind: "document", docId: `${ID}/../../x` },
      { docKind: "document", docId: `${ID}?x=1` },
      { docKind: "document", docId: `${ID}#frag` },
      { docKind: "document", docId: "short" },
      { docKind: "document", docId: `${ID}@evil.example` },
      { docKind: "forms", docId: ID },
      { docKind: "document/../x", docId: ID },
      { docKind: "evil.example/", docId: ID },
    ]) {
      await expect(checkGdocPublic(bad as unknown as GdocRef, { fetch: fetchMock }), JSON.stringify(bad)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("gdocPreviewUrl", () => {
  it("종류와 ID로 고정 호스트 주소를 만든다", () => {
    expect(gdocPreviewUrl(ref)).toBe(`https://docs.google.com/document/d/${ID}/preview`);
    expect(gdocPreviewUrl({ docKind: "presentation", docId: ID })).toBe(`https://docs.google.com/presentation/d/${ID}/preview`);
  });
});
