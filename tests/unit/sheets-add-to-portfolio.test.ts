import { describe, expect, it, vi } from "vitest";
import type { ApiFailure, ApiResult } from "@/lib/api-client";
import { createPortfolioAdder, type PortfolioIo } from "@/modules/sheets/client/add-to-portfolio";
import type { EntryRowView, EntryView, MyEntry } from "@/modules/sheets/entries";
import type { ChangeBody } from "@/modules/sheets/client/changes";

// 「포트폴리오에 담기」(ADR 0037): 담을 곳·이미 담김·충돌 다시 보내기·안내 문구·누름 잠금. 읽기·전송은 가짜다.

const P = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PROBLEM = { id: P, label: "하 3번" };

const ref = (key = "ref", label = "문항") => ({ key, label, type: "problem_ref" as const });
const text = { key: "memo", label: "감상", type: "text" as const };
const holding = (id: string, key = "ref", rowId = "a"): EntryRowView => ({ id: rowId, cells: { [key]: { id, state: "open" } } });

function table(templateId: string, title: string, opts: { columns?: MyEntry["template"]["columns"]; rows?: EntryRowView[]; mode?: "portfolio" | "assessment"; saved?: boolean } = {}): MyEntry {
  const rows = opts.rows ?? [];
  const saved = opts.saved ?? rows.length > 0;
  return {
    template: { id: templateId, title, mode: opts.mode ?? "portfolio", version: 1, rowMode: "growable", rowCount: null, columns: opts.columns ?? [ref(), text] },
    entry: { id: saved ? `e-${templateId}` : null, templateId, version: saved ? 3 : 0, status: saved ? "draft" : "empty", data: { rows }, notes: [] } as unknown as EntryView,
    dueAt: null,
    duePassed: false,
  };
}

const ok = <T>(data: T): ApiResult<T> => ({ ok: true, status: 200, data });
const fail = (status: number, code: string | null = null, extra?: Record<string, unknown>): ApiFailure => ({ ok: false, status, code, message: null, retryAfter: null, ...(extra ? { extra } : {}) });

type Sent = { templateId?: string; entryId?: string; version?: number; body: ChangeBody };
/** 저장 요청에 새 행을 뒤에 붙여 답한다(서버처럼). */
function saved(sent: Sent, before: EntryRowView[]): ApiResult<{ entry: EntryView }> {
  const cell = sent.body.cells[0];
  return ok({ entry: { id: sent.entryId ?? "new", version: (sent.version ?? 0) + 1, data: { rows: [...before, { id: cell.rowId, cells: { [cell.key]: cell.value } }] } } as unknown as EntryView });
}

function setup(tables: MyEntry[] | ApiFailure, options: { answer?: (sent: Sent, n: number) => ApiResult<{ entry: EntryView }>; open?: boolean; opensAt?: string | null } = {}) {
  const sent: Sent[] = [];
  const answer = (s: Sent) => {
    sent.push(s);
    const before = Array.isArray(tables) ? (tables.find((t) => t.template.id === s.templateId || `e-${t.template.id}` === s.entryId)?.entry.data.rows ?? []) : [];
    return options.answer ? options.answer(s, sent.length) : saved(s, before);
  };
  const io = {
    entries: vi.fn(async () => (Array.isArray(tables) ? ok({ entries: tables }) : tables)),
    access: vi.fn(async () => ok({ tabs: { portfolio: { open: options.open ?? true, opensAt: options.opensAt ?? null, closesAt: null } } })),
    create: vi.fn(async (templateId: string, body: ChangeBody) => answer({ templateId, body })),
    patch: vi.fn(async (entryId: string, version: number, body: ChangeBody) => answer({ entryId, version, body })),
  } satisfies PortfolioIo;
  const announced: string[] = [];
  const adder = createPortfolioAdder(io, (templateId) => announced.push(templateId));
  return { adder, io, sent, announced, shown: () => adder.getSnapshot() };
}

const message = (s: { shown: () => { message: { text: string } | null } }) => s.shown().message?.text;

describe("담을 곳", () => {
  it("담을 열이 하나면 바로 맨 아래 새 행에 담고 표·열·행 번호를 말한다", async () => {
    const s = setup([table("t1", "독서 기록", { rows: [{ id: "a", cells: { memo: "감상만" } }] })]);
    await s.adder.press(PROBLEM);
    const [{ entryId, version, body }] = s.sent;
    expect([entryId, version]).toEqual(["e-t1", 3]);
    const rowId = body.cells[0].rowId;
    expect(rowId).not.toBe("a");
    expect(body).toEqual({ cells: [{ rowId, key: "ref", value: { id: P } }], rows: { add: [{ id: rowId }] } });
    expect(message(s)).toBe("하 3번 문항을 「독서 기록」의 「문항」, 맨 아래 2번째 행에 담았습니다.");
    expect(s.shown().message?.templateId).toBe("t1");
    expect(s.announced).toEqual(["t1"]);
    expect(s.shown().busy).toBe(false);
  });

  it("저장한 적 없는 표는 첫 저장(POST)으로 담는다", async () => {
    const s = setup([table("t1", "독서 기록")]);
    await s.adder.press(PROBLEM);
    expect(s.io.create).toHaveBeenCalledTimes(1);
    expect(s.io.patch).not.toHaveBeenCalled();
    expect(message(s)).toContain("1번째 행");
  });

  it("담을 열이 여럿이면 고르고, 고른 뒤 다시 읽어 담는다. 수행평가 표는 없다", async () => {
    const s = setup([table("t1", "독서 기록", { columns: [ref(), ref("like", "비슷한 문항")] }), table("t2", "보고서", { mode: "assessment" })]);
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(0);
    expect(s.shown().picker).toEqual({
      label: "하 3번",
      options: [
        { templateId: "t1", key: "ref", name: "독서 기록 · 문항", contained: false },
        { templateId: "t1", key: "like", name: "독서 기록 · 비슷한 문항", contained: false },
      ],
    });
    await s.adder.choose(s.shown().picker!.options[1]);
    expect(s.io.entries).toHaveBeenCalledTimes(2);
    expect(s.sent[0].body.cells[0].key).toBe("like");
    expect(s.shown().picker).toBeNull();
  });

  it("고르는 창을 닫으면 아무것도 담지 않고 다시 누를 수 있다", async () => {
    const s = setup([table("t1", "가"), table("t2", "나")]);
    await s.adder.press(PROBLEM);
    s.adder.cancel();
    expect(s.shown()).toMatchObject({ busy: false, picker: null });
    await s.adder.press(PROBLEM);
    expect(s.shown().picker).not.toBeNull();
    expect(s.sent).toHaveLength(0);
  });

  it.each([
    ["포트폴리오 표 없음", [table("t", "보고서", { mode: "assessment" })], "하 3번: 게시된 포트폴리오 표가 없어 담지 않았습니다."],
    ["문항 열 없음", [table("t", "일지", { columns: [text] })], "하 3번: 문항 열이 있는 포트폴리오 표가 없어 담지 않았습니다."],
    ["500행", [table("t", "일지", { rows: Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, cells: {} })) })], "하 3번: 「일지」 표는 500행이 차서 담을 수 없습니다."],
  ])("담을 곳이 없으면 이유를 말한다: %s", async (_name, tables, expected) => {
    const s = setup(tables as MyEntry[]);
    await s.adder.press(PROBLEM);
    expect(message(s)).toBe(expected);
    expect(s.sent).toHaveLength(0);
  });

  it("표가 하나뿐이고 이미 담겨 있으면 담지 않고 알리며, 열린 표 탭에도 알린다", async () => {
    const s = setup([table("t1", "독서 기록", { rows: [holding(P.toUpperCase())] })]);
    await s.adder.press(PROBLEM);
    expect(message(s)).toBe("하 3번 문항은 이미 「독서 기록」에 담겨 있습니다.");
    expect(s.shown().message?.templateId).toBe("t1");
    expect(s.sent).toHaveLength(0);
    expect(s.announced).toEqual(["t1"]);
  });

  it("일부 표에만 있으면 담을 열이 하나여도 고르는 창에 담겨 있음으로 보인다", async () => {
    const s = setup([table("t1", "오답 노트", { rows: [holding(P)] }), table("t2", "탐구 기록", { rows: [holding(OTHER)] })]);
    await s.adder.press(PROBLEM);
    expect(s.shown().picker?.options).toEqual([
      { templateId: "t1", key: null, name: "오답 노트", contained: true },
      { templateId: "t2", key: "ref", name: "탐구 기록 · 문항", contained: false },
    ]);
    expect(s.announced).toEqual(["t1"]);
    await s.adder.choose(s.shown().picker!.options[1]);
    expect(s.sent[0].entryId).toBe("e-t2");
  });
});

describe("충돌", () => {
  const current = (rows: EntryRowView[], version = 4) => fail(409, "version_conflict", { current: { id: "e-t1", version, data: { rows } } });

  it("409면 current 위에 새 행으로 다시 보낸다", async () => {
    const s = setup([table("t1", "독서 기록", { rows: [holding(OTHER)] })], { answer: (sent, n) => (n === 1 ? current([holding(OTHER), holding(OTHER, "ref", "b")]) : saved(sent, [holding(OTHER), holding(OTHER, "ref", "b")])) });
    await s.adder.press(PROBLEM);
    expect(s.sent.map((x) => x.version)).toEqual([3, 4]);
    expect(message(s)).toContain("3번째 행");
  });

  it("409 뒤 같은 문항이 보이면 담지 않는다", async () => {
    const s = setup([table("t1", "독서 기록", { rows: [holding(OTHER)] })], { answer: () => current([holding(P)]) });
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(1);
    expect(message(s)).toBe("하 3번 문항은 이미 「독서 기록」에 담겨 있습니다.");
    expect(s.announced).toEqual(["t1"]);
  });

  it("다시 보내기가 3번을 넘으면 멈춘다", async () => {
    const s = setup([table("t1", "독서 기록", { rows: [holding(OTHER)] })], { answer: (_sent, n) => current([holding(OTHER)], 3 + n) });
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(4);
    expect(message(s)).toBe("하 3번: 표가 계속 바뀌어 담지 못했습니다. 잠시 뒤 다시 눌러 주세요.");
    expect(s.announced).toEqual([]);
  });

  it("첫 저장의 409면 PATCH로 다시 보낸다", async () => {
    const s = setup([table("t1", "독서 기록")], { answer: (sent, n) => (n === 1 ? current([holding(OTHER)], 1) : saved(sent, [holding(OTHER)])) });
    await s.adder.press(PROBLEM);
    expect(s.io.create).toHaveBeenCalledTimes(1);
    expect(s.io.patch).toHaveBeenCalledWith("e-t1", 1, expect.anything());
    expect(message(s)).toContain("2번째 행");
  });
});

describe("안내 문구", () => {
  const unknown = "하 3번: 담겼는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요(이미 담겼으면 알려 드립니다).";
  it.each([
    [fail(0, "network"), unknown],
    [fail(500), unknown],
    [fail(503), unknown],
    [fail(401), "하 3번: 로그인이 끝나 담지 않았습니다. 다시 로그인한 뒤 눌러 주세요."],
    [fail(423, "closed"), "하 3번: 지금은 포트폴리오를 작성할 수 있는 시간이 아닙니다."],
    [fail(409, "read_only"), "하 3번: 읽기 전용 학년도라 담을 수 없습니다."],
    [fail(409, "session_changed"), "하 3번: 다른 학생으로 로그인되어 있습니다. 화면을 새로 고쳐 주세요."],
    [fail(409, "template_stale"), "하 3번: 표가 방금 바뀌어 담지 못했습니다. 다시 눌러 주세요."],
    [fail(403, "entry_locked"), "하 3번: 이 표에는 지금 담을 수 없습니다. 다시 눌러 주세요."],
    [fail(400, "invalid_problem_ref"), "하 3번: 이 문항은 비공개로 바뀌었거나 지워져 담을 수 없습니다."],
    [fail(400, "too_many_rows"), "하 3번: 「독서 기록」 표는 500행이 차서 담을 수 없습니다."],
    [fail(413, "entry_too_large"), "하 3번: 「독서 기록」에 저장할 수 있는 크기를 넘어 담을 수 없습니다."],
    [fail(400, "invalid_request"), "하 3번: 담지 못했습니다. 화면을 새로 고친 뒤 다시 눌러 주세요."],
  ])("저장 응답 %o", async (failure, expected) => {
    const s = setup([table("t1", "독서 기록")], { answer: () => failure });
    await s.adder.press(PROBLEM);
    expect(message(s)).toBe(expected);
    expect(s.announced).toEqual([]);
    expect(s.shown().busy).toBe(false);
  });

  it.each([
    [fail(0, "network"), "하 3번: 담지 않았습니다. 인터넷 연결을 확인하고 다시 눌러 주세요."],
    [fail(401), "하 3번: 로그인이 끝나 담지 않았습니다. 다시 로그인한 뒤 눌러 주세요."],
    [fail(409, "session_changed"), "하 3번: 다른 학생으로 로그인되어 있습니다. 화면을 새로 고쳐 주세요."],
  ])("읽기 실패 %o는 아무것도 보내지 않는다", async (failure, expected) => {
    const s = setup(failure);
    await s.adder.press(PROBLEM);
    expect(message(s)).toBe(expected);
    expect(s.sent).toHaveLength(0);
  });

  it("닫혀 있으면 고르는 창 전에 알리고 다음 열리는 시각을 보인다", async () => {
    const s = setup([table("t1", "가"), table("t2", "나")], { open: false, opensAt: "2030-03-04T00:00:00.000Z" });
    await s.adder.press(PROBLEM);
    expect(s.shown().picker).toBeNull();
    expect(message(s)).toMatch(/^하 3번: 지금은 포트폴리오를 작성할 수 있는 시간이 아닙니다\. 다음에 열리는 시각: 2030-03-04 09:00$/);
    expect(s.sent).toHaveLength(0);
  });

  it("시간 읽기가 실패하면 그냥 담는다(서버의 423이 정한다)", async () => {
    const s = setup([table("t1", "가")]);
    s.io.access.mockResolvedValueOnce(fail(500) as never);
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(1);
  });
});

describe("담는 사이 바뀐 것", () => {
  const two = () => [table("t1", "가"), table("t2", "나")];

  it("고른 표가 그사이 500행이 차면 보내지 않는다", async () => {
    const tables = two();
    const s = setup(tables);
    await s.adder.press(PROBLEM);
    tables[0] = table("t1", "가", { rows: Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, cells: {} })) });
    await s.adder.choose(s.shown().picker!.options[0]);
    expect(message(s)).toBe("하 3번: 「가」 표는 500행이 차서 담을 수 없습니다.");
    expect(s.sent).toHaveLength(0);
  });

  it("고르는 사이 그 열이 없어지면 보내지 않는다", async () => {
    const tables = two();
    const s = setup(tables);
    await s.adder.press(PROBLEM);
    tables[0] = table("t1", "가", { columns: [text] });
    await s.adder.choose(s.shown().picker!.options[0]);
    expect(message(s)).toBe("하 3번: 이 표에는 지금 담을 수 없습니다. 다시 눌러 주세요.");
    expect(s.sent).toHaveLength(0);
  });

  it("저장이 423이면 시간표를 다시 읽어 다음 열리는 시각을 보인다", async () => {
    const s = setup([table("t1", "가")], { answer: () => fail(423, "closed") });
    s.io.access
      .mockResolvedValueOnce(ok({ tabs: { portfolio: { open: true, opensAt: null, closesAt: null } } }))
      .mockResolvedValueOnce(ok({ tabs: { portfolio: { open: false, opensAt: "2030-03-04T00:00:00.000Z", closesAt: null } } }));
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(1);
    expect(message(s)).toBe("하 3번: 지금은 포트폴리오를 작성할 수 있는 시간이 아닙니다. 다음에 열리는 시각: 2030-03-04 09:00");
  });
});

describe("누르는 동안", () => {
  it("같은 순간의 두 번째 누름을 버리고, 저장 중에 다른 문항으로 넘겨 눌러도 처음 문항의 결과를 보인다", async () => {
    const s = setup([table("t1", "독서 기록")]);
    const first = s.adder.press(PROBLEM);
    expect(s.shown().busy).toBe(true);
    const second = s.adder.press(PROBLEM);
    const moved = s.adder.press({ id: OTHER, label: "하 4번" });
    await Promise.all([first, second, moved]);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0].body.cells[0].value).toEqual({ id: P });
    expect(message(s)).toContain("하 3번 문항을");
  });

  it("고르는 창에서 두 번 눌러도 한 번만 담는다", async () => {
    const s = setup([table("t1", "가"), table("t2", "나")]);
    await s.adder.press(PROBLEM);
    const option = s.shown().picker!.options[0];
    await Promise.all([s.adder.choose(option), s.adder.choose(option)]);
    expect(s.sent).toHaveLength(1);
  });

  it("응답을 잃고 다시 눌러 같은 표를 골라도 두 번 담지 않는다", async () => {
    const tables = [table("t1", "독서 기록")];
    const s = setup(tables, {
      answer: (sent) => {
        tables[0] = table("t1", "독서 기록", { rows: [{ id: sent.body.cells[0].rowId, cells: { ref: { id: P, state: "open" } } }] });
        return fail(0, "network");
      },
    });
    await s.adder.press(PROBLEM);
    await s.adder.press(PROBLEM);
    expect(s.sent).toHaveLength(1);
    expect(message(s)).toBe("하 3번 문항은 이미 「독서 기록」에 담겨 있습니다.");
    expect(s.announced).toEqual(["t1"]);
  });
});
