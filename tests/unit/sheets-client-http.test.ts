import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpTransport, submitEntry, toSendResult } from "@/modules/sheets/client/http";

const view = (over: Record<string, unknown> = {}) => ({ id: "e1", templateId: "t1", version: 3, status: "draft", data: { rows: [{ id: "r1", cells: { a: "x" } }] }, teacher: {}, notes: [], ...over });
const fail = (status: number, code: string | null, extra?: Record<string, unknown>) => ({ ok: false as const, status, code, message: "메시지", retryAfter: null, ...(extra ? { extra } : {}) });

describe("저장 응답 해석", () => {
  it("성공은 서버가 확인한 엔트리(id·버전·상태·행)다", () => {
    expect(toSendResult({ ok: true, status: 200, data: { entry: view() } as never })).toEqual({ kind: "ok", entry: { id: "e1", version: 3, status: "draft", rows: [{ id: "r1", cells: { a: "x" } }] } });
  });

  it("네트워크 실패·서버 오류·로그인 끊김은 오프라인(보관 후 재시도)이다", () => {
    for (const status of [0, 500, 502, 503, 401]) expect(toSendResult(fail(status, null)).kind).toBe("offline");
  });

  it("409 version_conflict는 current를 싣고, current가 없으면 거부다", () => {
    expect(toSendResult(fail(409, "version_conflict", { current: view({ version: 7, status: "submitted" }) }))).toEqual({
      kind: "conflict",
      current: { id: "e1", version: 7, status: "submitted", rows: [{ id: "r1", cells: { a: "x" } }] },
    });
    expect(toSendResult(fail(409, "version_conflict")).kind).toBe("rejected");
  });

  it("409 template_stale·read_only, 423, 403, 400·413을 구분한다", () => {
    expect(toSendResult(fail(409, "template_stale"))).toEqual({ kind: "template_stale" });
    expect(toSendResult(fail(409, "read_only")).kind).toBe("locked");
    expect(toSendResult(fail(423, "closed")).kind).toBe("closed");
    expect(toSendResult(fail(403, "entry_locked")).kind).toBe("locked");
    expect(toSendResult(fail(400, "too_many_rows")).kind).toBe("rejected");
    expect(toSendResult(fail(413, "entry_too_large")).kind).toBe("rejected");
  });
});

describe("HTTP 전송", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("PATCH는 If-Match에 따옴표 친 버전을 싣고, 첫 저장은 POST다", async () => {
    const fetchMock = respond(200, { entry: view({ version: 4 }) });
    vi.stubGlobal("fetch", fetchMock);
    const transport = createHttpTransport("c1");
    await transport.patch("e1", 3, { cells: [] });
    await transport.createFirst("t1", { cells: [] });
    const [patchUrl, patchInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(patchUrl).toBe("/api/courses/c1/entries/e1");
    expect(patchInit.method).toBe("PATCH");
    expect(patchInit.headers).toEqual({ "content-type": "application/json", "If-Match": '"3"' });
    const [firstUrl, firstInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(firstUrl).toBe("/api/courses/c1/templates/t1/entry");
    expect(firstInit.method).toBe("POST");
  });

  it("제출: 성공은 확인된 엔트리, 필수 빠짐 400은 missing(행 없음 분기 포함)을 돌려준다", async () => {
    vi.stubGlobal("fetch", respond(200, { entry: view({ status: "submitted", version: 5 }) }));
    expect(await submitEntry("c1", "e1")).toMatchObject({ kind: "ok", entry: { status: "submitted", version: 5 } });

    const missing = [{ rowId: null, key: null, label: null, message: "행을 1개 이상 입력해 주세요." }];
    vi.stubGlobal("fetch", respond(400, { error: { code: "required_missing", message: "행을 1개 이상 입력해 주세요." }, missing }));
    expect(await submitEntry("c1", "e1")).toEqual({ kind: "missing", message: "행을 1개 이상 입력해 주세요.", missing });

    vi.stubGlobal("fetch", respond(400, { error: { code: "entry_empty", message: "아직 저장한 내용이 없어 제출할 수 없습니다." } }));
    expect(await submitEntry("c1", "e1")).toEqual({ kind: "error", message: "아직 저장한 내용이 없어 제출할 수 없습니다." });

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("net"))));
    expect((await submitEntry("c1", "e1")).kind).toBe("error");
  });
});
