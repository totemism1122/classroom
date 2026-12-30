import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpTransport, fetchMyEntries, submitEntry, toSendResult } from "@/modules/sheets/client/http";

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

  it("409 template_stale·session_changed, 423, 제출·채점 403, 그 밖의 403·읽기 전용 409, 400·413을 구분한다(사용자 결정 O·P, M1)", () => {
    expect(toSendResult(fail(409, "template_stale"))).toEqual({ kind: "template_stale" });
    expect(toSendResult(fail(409, "session_changed")).kind).toBe("session_changed");
    expect(toSendResult(fail(423, "closed")).kind).toBe("closed");
    expect(toSendResult(fail(403, "entry_locked")).kind).toBe("locked"); // 제출·채점된 엔트리만 보관분을 버린다
    expect(toSendResult(fail(403, "forbidden")).kind).toBe("closed"); // 게시 취소·보관 등은 보관을 유지한 채 멈춘다
    expect(toSendResult(fail(409, "read_only")).kind).toBe("closed");
    expect(toSendResult(fail(403, "teacher_only_column")).kind).toBe("invalid_cells");
    expect(toSendResult(fail(400, "invalid_request")).kind).toBe("invalid_cells");
    for (const code of ["too_many_rows", "rows_not_allowed", "if_match_required", "student_id_required"]) expect(toSendResult(fail(400, code)).kind).toBe("rejected");
    expect(toSendResult(fail(413, "entry_too_large")).kind).toBe("rejected");
  });
});

describe("무효한 사진 id (invalid_attachment)", () => {
  it("본문의 invalid 목록을 싣는 invalid_attachments로, 목록이 없으면 거부로 해석한다(보관분을 버리지 않는다)", () => {
    expect(toSendResult(fail(400, "invalid_attachment", { invalid: ["a", "b"] }))).toEqual({ kind: "invalid_attachments", ids: ["a", "b"], message: "메시지" });
    expect(toSendResult(fail(400, "invalid_attachment")).kind).toBe("rejected");
    expect(toSendResult(fail(400, "invalid_attachment", { invalid: [] })).kind).toBe("rejected");
  });
});

describe("무효한 문항 id (invalid_problem_ref, 이슈 110)", () => {
  it("본문의 invalid 목록을 싣는 invalid_problems로, 목록이 없으면 거부로 해석한다(보관분을 버리지 않는다)", () => {
    expect(toSendResult(fail(400, "invalid_problem_ref", { invalid: ["a"] }))).toEqual({ kind: "invalid_problems", ids: ["a"], message: "메시지" });
    expect(toSendResult(fail(400, "invalid_problem_ref")).kind).toBe("rejected");
    expect(toSendResult(fail(400, "invalid_problem_ref", { invalid: [] })).kind).toBe("rejected");
  });
});

describe("HTTP 전송", () => {
  afterEach(() => vi.unstubAllGlobals());
  const respond = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("PATCH는 If-Match에 따옴표 친 버전과 기대 학생 헤더를 싣고, 첫 저장은 POST다", async () => {
    const fetchMock = respond(200, { entry: view({ version: 4 }) });
    vi.stubGlobal("fetch", fetchMock);
    const transport = createHttpTransport("c1", "s1");
    await transport.patch("e1", 3, { cells: [] });
    await transport.createFirst("t1", { cells: [] });
    const [patchUrl, patchInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(patchUrl).toBe("/api/courses/c1/entries/e1");
    expect(patchInit.method).toBe("PATCH");
    expect(patchInit.headers).toEqual({ "content-type": "application/json", "X-Student-Id": "s1", "If-Match": '"3"' });
    const [firstUrl, firstInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(firstUrl).toBe("/api/courses/c1/templates/t1/entry");
    expect(firstInit.method).toBe("POST");
    expect((firstInit.headers as Record<string, string>)["X-Student-Id"]).toBe("s1");
  });

  it("제출: 성공은 확인된 엔트리, 필수 빠짐 400은 missing(행 없음 분기 포함)을 돌려준다", async () => {
    vi.stubGlobal("fetch", respond(200, { entry: view({ status: "submitted", version: 5 }) }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toMatchObject({ kind: "ok", entry: { status: "submitted", version: 5 } });

    const missing = [{ rowId: null, key: null, label: null, message: "행을 1개 이상 입력해 주세요." }];
    vi.stubGlobal("fetch", respond(400, { error: { code: "required_missing", message: "행을 1개 이상 입력해 주세요." }, missing }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "missing", message: "행을 1개 이상 입력해 주세요.", missing });

    vi.stubGlobal("fetch", respond(400, { error: { code: "entry_empty", message: "아직 저장한 내용이 없어 제출할 수 없습니다." } }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "error", message: "아직 저장한 내용이 없어 제출할 수 없습니다." });

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("net"))));
    // 처리됐는지 알 수 없는 답(연결 끊김·5xx·빈 본문)과 이미 제출된 기록은 읽어서 확인해야 한다(이슈 319)
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "unknown" });
    vi.stubGlobal("fetch", respond(502, {}));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "unknown" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 200 })));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "unknown" });
    vi.stubGlobal("fetch", respond(403, { error: { code: "entry_locked", message: "고칠 수 없습니다." } }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "unknown" });
    vi.stubGlobal("fetch", respond(423, { error: { code: "deadline_passed", message: "마감이 지났습니다." } }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "error", message: "마감이 지났습니다." });

    const current = view({ version: 9 });
    vi.stubGlobal("fetch", respond(409, { error: { code: "version_conflict", message: "바뀜" }, current }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toMatchObject({ kind: "conflict", current: { version: 9 } });
    vi.stubGlobal("fetch", respond(409, { error: { code: "session_changed", message: "다른 학생" } }));
    expect(await submitEntry("c1", "s1", "e1", 3)).toEqual({ kind: "session_changed" });
  });
});

describe("제출·목록 요청 헤더", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("제출은 확인한 버전을 If-Match로, 모든 요청은 기대 학생 헤더를 싣는다", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ entry: view({ status: "submitted" }) }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await submitEntry("c1", "s1", "e1", 4);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).toEqual({ "X-Student-Id": "s1", "If-Match": '"4"' });
  });

  it("entries/mine: 성공·session_changed·그 밖의 실패를 구분한다", async () => {
    const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", reply(200, { entries: [] }));
    expect(await fetchMyEntries("c1", "s1")).toEqual({ kind: "ok", entries: [] });
    vi.stubGlobal("fetch", reply(409, { error: { code: "session_changed", message: "x" } }));
    expect(await fetchMyEntries("c1", "s1")).toEqual({ kind: "session_changed" });
    vi.stubGlobal("fetch", reply(500, { error: { code: "internal", message: "x" } }));
    expect(await fetchMyEntries("c1", "s1")).toEqual({ kind: "error" });
    vi.stubGlobal("fetch", reply(401, { error: { code: "unauthorized", message: "x" } }));
    expect(await fetchMyEntries("c1", "s1")).toEqual({ kind: "unauthorized" });
    const mock = reply(200, { entries: [] });
    vi.stubGlobal("fetch", mock);
    await fetchMyEntries("c1", "s1");
    expect((mock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual({ "X-Student-Id": "s1" });
  });
});
