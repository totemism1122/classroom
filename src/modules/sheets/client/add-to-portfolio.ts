// 연습문제 화면의 「포트폴리오에 담기」(ADR 0037): 담을 표를 고르고, 포트폴리오 표 맨 아래 새 행에 문항 칸 하나를 쓴다.
// 지금 있는 표 API만 쓰는 한 번의 요청이다. 기기에 두지 않고 나중에 다시 보내지 않으므로, 실패하면 이유를 말하고 학생이 다시 누른다.
import { trackWrite } from "@/lib/student-writes";
import { getJson, patchJson, postJson, type ApiFailure, type ApiResult } from "@/lib/api-client";
import { formatSeoulDateTime } from "@/lib/format";
import type { TabStatus } from "@/modules/access";
import type { EntryRowView, EntryView, MyEntry } from "../entries";
import { LIMITS } from "../types";
import type { ChangeBody } from "./changes";

/** 409 version_conflict 뒤에 다시 보내는 수 */
const MAX_RESENDS = 3;

type Access = { tabs: { portfolio: Pick<TabStatus, "open" | "opensAt"> } };

export type PortfolioIo = {
  entries(): Promise<ApiResult<{ entries: MyEntry[] }>>;
  access(): Promise<ApiResult<Access>>;
  create(templateId: string, body: ChangeBody): Promise<ApiResult<{ entry: EntryView }>>;
  patch(entryId: string, version: number, body: ChangeBody): Promise<ApiResult<{ entry: EntryView }>>;
};

export function httpPortfolioIo(courseId: string, studentId: string): PortfolioIo {
  const base = `/api/courses/${courseId}`;
  const headers = { "X-Student-Id": studentId };
  return {
    entries: () => getJson(`${base}/entries/mine`, { headers }),
    access: () => getJson(`${base}/access`),
    create: (templateId, body) => trackWrite(studentId, courseId, postJson(`${base}/templates/${templateId}/entry`, body, { headers })),
    patch: (entryId, version, body) => trackWrite(studentId, courseId, patchJson(`${base}/entries/${entryId}`, body, { headers: { ...headers, "If-Match": `"${version}"` } })),
  };
}

/** 담고 있는 문항: 누른 때의 id와 화면에 부르는 이름("하 3번") */
export type PortfolioProblem = { id: string; label: string };
/** 고르는 창의 한 줄. 이미 그 문항이 있는 표는 `contained`이고 고를 수 없다(key 없음). */
export type PortfolioOption = { templateId: string; key: string | null; name: string; contained: boolean };
export type PortfolioState = {
  busy: boolean;
  picker: { label: string; options: PortfolioOption[] } | null;
  message: { tone: "ok" | "error"; text: string; templateId?: string } | null;
};

const refColumns = (t: MyEntry) => t.template.columns.filter((c) => c.type === "problem_ref");

const holds = (t: MyEntry, rows: EntryRowView[], problemId: string): boolean => {
  const wanted = problemId.toLowerCase();
  return rows.some((row) => refColumns(t).some((c) => (row.cells[c.key] as { id?: string } | undefined)?.id?.toLowerCase() === wanted));
};

const isFull = (rows: EntryRowView[]) => rows.length >= LIMITS.growableRows;

const TOO_MANY = (title: string) => `「${title}」 표는 ${LIMITS.growableRows}행이 차서 담을 수 없습니다.`;
const CLOSED = "지금은 포트폴리오를 작성할 수 있는 시간이 아닙니다.";
const LOGGED_OUT = "로그인이 끝나 담지 않았습니다. 다시 로그인한 뒤 눌러 주세요.";
const OTHER_STUDENT = "다른 학생으로 로그인되어 있습니다. 화면을 새로 고쳐 주세요.";
const UNAVAILABLE = "이 표에는 지금 담을 수 없습니다. 다시 눌러 주세요.";

/** 읽기가 실패하면 아직 아무것도 보내지 않았다. */
function readFailureText(failure: ApiFailure): string {
  if (failure.status === 0 || failure.status >= 500) return "담지 않았습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.";
  if (failure.status === 401) return LOGGED_OUT;
  if (failure.code === "session_changed") return OTHER_STUDENT;
  return "담지 않았습니다. 화면을 새로 고친 뒤 다시 눌러 주세요.";
}

/** 저장 요청의 실패(ADR 0037 5절). 423은 여는 시각을 덧붙이므로 따로 다룬다. */
function writeFailureText(failure: ApiFailure, title: string): string {
  const { status, code } = failure;
  if (status === 0 || status >= 500) return "담겼는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요(이미 담겼으면 알려 드립니다).";
  if (status === 401) return LOGGED_OUT;
  if (code === "version_conflict") return "표가 계속 바뀌어 담지 못했습니다. 잠시 뒤 다시 눌러 주세요.";
  if (code === "read_only") return "읽기 전용 학년도라 담을 수 없습니다.";
  if (code === "session_changed") return OTHER_STUDENT;
  if (code === "template_stale") return "표가 방금 바뀌어 담지 못했습니다. 다시 눌러 주세요.";
  if (status === 403) return UNAVAILABLE;
  if (code === "invalid_problem_ref") return "이 문항은 비공개로 바뀌었거나 지워져 담을 수 없습니다.";
  if (code === "too_many_rows") return TOO_MANY(title);
  if (status === 413) return `「${title}」에 저장할 수 있는 크기를 넘어 담을 수 없습니다.`;
  return "담지 못했습니다. 화면을 새로 고친 뒤 다시 눌러 주세요.";
}

/** `announce`는 그 표의 내용이 화면과 다를 수 있음을 열린 표 탭에 알린다(담았을 때와 이미 담긴 것을 봤을 때). */
export function createPortfolioAdder(io: PortfolioIo, announce: (templateId: string) => void) {
  let state: PortfolioState = { busy: false, picker: null, message: null };
  let problem: PortfolioProblem | null = null; // 있으면 잠긴 상태: 누른 순간부터 끝나거나 고르는 창을 닫을 때까지
  const listeners = new Set<() => void>();
  const set = (next: PortfolioState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const finish = (message: PortfolioState["message"]) => {
    problem = null;
    set({ busy: false, picker: null, message });
  };
  const error = (text: string) => finish({ tone: "error", text: `${problem!.label}: ${text}` });
  const already = (t: MyEntry) => {
    announce(t.template.id);
    finish({ tone: "ok", text: `${problem!.label} 문항은 이미 「${t.template.title}」에 담겨 있습니다.`, templateId: t.template.id });
  };
  const closedText = (access: ApiResult<Access>) => {
    const opensAt = access.ok ? access.data.tabs.portfolio.opensAt : null;
    return opensAt ? `${CLOSED} 다음에 열리는 시각: ${formatSeoulDateTime(opensAt)}` : CLOSED;
  };

  async function save(t: MyEntry, key: string): Promise<void> {
    const { id: problemId, label } = problem!;
    const { id: templateId, title } = t.template;
    let { id: entryId, version } = t.entry;
    let rows = t.entry.data.rows;
    for (let resends = 0; ; resends++) {
      if (holds(t, rows, problemId)) return already(t);
      if (isFull(rows)) return error(TOO_MANY(title));
      const rowId = crypto.randomUUID();
      const body: ChangeBody = { cells: [{ rowId, key, value: { id: problemId } }], rows: { add: [{ id: rowId }] } };
      const result = entryId === null ? await io.create(templateId, body) : await io.patch(entryId, version, body);
      if (result.ok) {
        const number = result.data.entry.data.rows.findIndex((r) => r.id === rowId) + 1;
        const column = refColumns(t).find((c) => c.key === key)!.label;
        announce(templateId);
        return finish({ tone: "ok", text: `${label} 문항을 「${title}」의 「${column}」, 맨 아래 ${number}번째 행에 담았습니다.`, templateId });
      }
      const current = result.extra?.current as Partial<EntryView> | undefined;
      if (result.code === "version_conflict" && resends < MAX_RESENDS && typeof current?.version === "number" && current.data?.rows) {
        entryId = current.id ?? null;
        version = current.version;
        rows = current.data.rows;
        continue;
      }
      if (result.status === 423) return error(closedText(await io.access()));
      return error(writeFailureText(result, title));
    }
  }

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => state,

    async press(pressed: PortfolioProblem): Promise<void> {
      if (problem) return;
      problem = pressed;
      set({ busy: true, picker: null, message: null });
      const [read, access] = await Promise.all([io.entries(), io.access()]);
      if (!read.ok) return error(readFailureText(read));
      if (access.ok && !access.data.tabs.portfolio.open) return error(closedText(access));

      const portfolios = read.data.entries.filter((e) => e.template.mode === "portfolio");
      if (portfolios.length === 0) return error("게시된 포트폴리오 표가 없어 담지 않았습니다.");
      const tables = portfolios.filter((t) => refColumns(t).length > 0);
      if (tables.length === 0) return error("문항 열이 있는 포트폴리오 표가 없어 담지 않았습니다.");

      const containing = tables.filter((t) => holds(t, t.entry.data.rows, pressed.id));
      const addable = tables.filter((t) => !containing.includes(t) && !isFull(t.entry.data.rows));
      const options = addable.flatMap((t) => refColumns(t).map((c) => ({ table: t, key: c.key, name: `${t.template.title} · ${c.label}` })));
      if (options.length === 0) return containing.length > 0 ? already(containing[0]) : error(TOO_MANY(tables[0].template.title));
      if (options.length === 1 && containing.length === 0) return save(options[0].table, options[0].key);

      for (const t of containing) announce(t.template.id);
      set({
        busy: true,
        message: null,
        picker: {
          label: pressed.label,
          options: [
            ...containing.map((t) => ({ templateId: t.template.id, key: null, name: t.template.title, contained: true })),
            ...options.map(({ table, key, name }) => ({ templateId: table.template.id, key, name, contained: false })),
          ],
        },
      });
    },

    /** 고른 뒤 다시 읽고, 그 표를 다시 검사해 담는다. */
    async choose(option: PortfolioOption): Promise<void> {
      const { key } = option;
      if (!state.picker || key === null) return;
      set({ busy: true, picker: null, message: null });
      const read = await io.entries();
      if (!read.ok) return error(readFailureText(read));
      const t = read.data.entries.find((e) => e.template.id === option.templateId);
      if (!t || !refColumns(t).some((c) => c.key === key)) return error(UNAVAILABLE);
      return save(t, key);
    },

    cancel(): void {
      if (state.picker) finish(null);
    },
  };
}

export type PortfolioAdder = ReturnType<typeof createPortfolioAdder>;
