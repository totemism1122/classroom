"use client";

import { flexRender, getCoreRowModel, getFilteredRowModel, getSortedRowModel, useReactTable, type ColumnDef, type SortingState } from "@tanstack/react-table";
import { useMemo, useRef, useState, type MouseEvent } from "react";
import { GuardedLink } from "@/components/shell/guarded-link";
import { SteadyInput } from "@/components/steady-input";
import { getJson, patchJson } from "@/lib/api-client";
import { courseLabel } from "@/lib/format";
import { useHydrated } from "@/lib/use-hydrated";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import type { Aggregate, AggregateColumn, AggregateRow } from "@/modules/sheets/aggregate";
import { SCORE_TEXT_MESSAGE, numberText, parseNumberText, parseScoreText } from "@/modules/sheets/number-text";
import type { TeacherEntry } from "@/modules/sheets/teacher-entries";
import { PanelMessage, type PanelMessageValue } from "./panel-message";
import type { CourseHeader } from "./students-panel";
import { BTN, BTN_PRIMARY, CARD, INPUT, SELECT, TD, TH } from "./ui";

// 템플릿별 집계 보기(이슈 152): 학생×열 표(정렬·필터)와 teacherOnly 열·총점의 일괄 입력.
// 학생 열은 읽기만 한다(절대 규칙 4). 일괄 저장은 새 API 없이 기존 교사 PATCH를 엔트리마다 `If-Match: "<version>"`으로 부른다.
// 한 엔트리가 409 version_conflict여도 나머지는 저장된다: 충돌한 엔트리는 서버의 최신 값으로 되돌리고 그 행에만 표시한다.
// 숫자 열과 총점의 초안은 친 글자 그대로다(number-text). 잘못된 글이 있는 학생은 보내지 않고 글을 남긴 채 그 행에 이유를 표시한다.

type Props = { course: CourseHeader; templateId: string; aggregate: Aggregate };
type Result = { kind: "saved" | "conflict" | "error"; text: string };
const LEAVE_MESSAGE = "저장하지 않은 점수·교사 열 입력이 사라집니다. 떠날까요?";
type CellKey = `${string}|${string}`;

const cellKey = (rowKey: string, column: string): CellKey => `${rowKey}|${column}`;
const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
const numberOrNone = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));
const NUMERIC = { sortingFn: "basic", sortUndefined: "last" } as const;
const NUMBER_INPUT = `${INPUT} w-24 aria-[invalid=true]:border-danger`;

/** 초안을 보낼 값으로 바꾼다. 숫자 열의 초안만 친 글자라 검사하되, 저장된 값과 같으면 지금 범위를 벗어나도 바뀌지 않은 것으로 본다. */
const checkDraft = (c: AggregateColumn, draft: unknown, saved: unknown) => {
  if (c.type !== "number") return { ok: true as const, value: draft };
  const text = draft as string;
  if (text.trim() !== "" && Number(text) === saved) return { ok: true as const, value: saved };
  return parseNumberText({ key: c.key, label: c.label, type: "number", min: c.min ?? undefined, max: c.max ?? undefined }, text);
};

/** 한 학생의 저장할 변경. problem이 있으면 보내지 않는다. */
type Change = { cells: { rowId: string; key: string; value: unknown }[]; score?: number | null; problem?: string };

export function AggregatePanel({ course, templateId, aggregate }: Props) {
  const hydrated = useHydrated();
  const [rows, setRows] = useState<AggregateRow[]>(aggregate.rows);
  const [cellDraft, setCellDraft] = useState<Record<CellKey, unknown>>({});
  const [scoreDraft, setScoreDraft] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<PanelMessageValue>(null);
  const [sorting, setSorting] = useState<SortingState>([]);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const base = `/admin/courses/${course.id}/templates/${templateId}/entries`;
  const exportHref = `/api/admin/courses/${course.id}/templates/${templateId}/export.xlsx?layout=single&teacherColumns=1&hidden=0`;
  const editable = !course.readOnly;
  const teacherCols = useMemo(() => aggregate.columns.filter((c) => c.teacherOnly), [aggregate.columns]);
  const studentCols = useMemo(() => aggregate.columns.filter((c) => !c.teacherOnly), [aggregate.columns]);

  const valueOf = (row: AggregateRow, key: string): unknown => (cellKey(row.key, key) in cellDraft ? cellDraft[cellKey(row.key, key)] : (row.teacher[key] ?? null));
  const scoreOf = (row: AggregateRow): string => (row.entryId !== null && row.entryId in scoreDraft ? scoreDraft[row.entryId] : numberText(row.score));
  // 초안을 저장된 값과 견주어 다른 것만 모은다. 잘못된 글은 바뀐 것으로 센다(나가기 경고).
  const changes = useMemo(() => {
    const map = new Map<string, Change>();
    const of = (id: string) => {
      const change = map.get(id) ?? { cells: [] };
      map.set(id, change);
      return change;
    };
    for (const row of rows) {
      if (row.entryId === null) continue;
      for (const c of teacherCols) {
        const k = cellKey(row.key, c.key);
        if (row.rowId === null || !(k in cellDraft)) continue;
        const checked = checkDraft(c, cellDraft[k], row.teacher[c.key]);
        if (!checked.ok) of(row.entryId).problem = checked.message;
        else if (!same(checked.value, row.teacher[c.key])) of(row.entryId).cells.push({ rowId: row.rowId, key: c.key, value: checked.value });
      }
      if (row.first && row.entryId in scoreDraft) {
        const score = parseScoreText(scoreDraft[row.entryId]);
        if (score === undefined) of(row.entryId).problem = SCORE_TEXT_MESSAGE;
        else if (!same(score, row.score)) of(row.entryId).score = score;
      }
    }
    return map;
  }, [rows, cellDraft, scoreDraft, teacherCols]);

  useLeaveGuard(changes.size > 0 ? LEAVE_MESSAGE : null);
  const pass = useRef(false);
  // 내보내기: 서버 사전 검사(?check=1)를 통과해야 내려받는다(entries-panel과 같다)
  const checkAndDownload = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const link = event.currentTarget;
    setMessage(null);
    const res = await getJson(`${exportHref}&check=1`);
    if (!res.ok) return setMessage({ kind: "error", text: res.message ?? (res.status === 401 ? "로그인이 풀렸습니다. 다시 로그인해 주세요." : "내보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.") });
    pass.current = true;
    link.click();
  };

  // 정렬·필터는 저장된 값 기준이다(입력 중인 값은 저장하면 반영된다)
  // 숫자 열의 빈 값은 undefined로 두어 방향과 무관하게 뒤로 보낸다(Number("")는 0이라 값처럼 섞인다).
  const columns = useMemo<ColumnDef<AggregateRow>[]>(() => {
    const defs: ColumnDef<AggregateRow>[] = [
      { id: "number", header: "번호", accessorFn: (r) => r.number },
      { id: "name", header: "이름", accessorFn: (r) => r.name ?? "" },
      { id: "status", header: "상태", accessorFn: (r) => r.status, filterFn: "equalsString" },
      { id: "row", header: "행", accessorFn: (r) => (typeof r.rowLabel === "number" ? r.rowLabel : 0), enableSorting: false },
      ...studentCols.map<ColumnDef<AggregateRow>>((c) =>
        c.type === "number"
          ? { id: `s:${c.key}`, header: c.label, accessorFn: (r) => numberOrNone(r.cells[c.key]), ...NUMERIC }
          : { id: `s:${c.key}`, header: c.label, accessorFn: (r) => r.cells[c.key] ?? "", sortingFn: "alphanumeric" },
      ),
      ...teacherCols.map<ColumnDef<AggregateRow>>((c) =>
        c.type === "number"
          ? { id: `t:${c.key}`, header: c.label, accessorFn: (r) => numberOrNone(r.teacher[c.key]), ...NUMERIC }
          : { id: `t:${c.key}`, header: c.label, accessorFn: (r) => r.teacher[c.key] ?? "" },
      ),
      { id: "score", header: "총점", accessorFn: (r) => r.score ?? undefined, ...NUMERIC },
      { id: "result", header: "저장 결과", enableSorting: false, accessorFn: (r) => results[r.entryId ?? ""]?.text ?? "" },
    ];
    return defs;
  }, [studentCols, teacherCols, results]);

  const columnFilters = useMemo(() => (status ? [{ id: "status", value: status }] : []), [status]);
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting, globalFilter: search, columnFilters },
    autoResetPageIndex: false, // 쪽 나누기가 없다(상태가 매 렌더 새로 만들어지면 되돌림이 끝없이 이어진다)
    onSortingChange: setSorting,
    // 아래 함수는 열과 상관없이 행 전체를 보므로 열 하나에만 건다(기본값은 맞지 않는 행을 열 수만큼 다시 본다)
    getColumnCanGlobalFilter: (column) => column.id === "number",
    globalFilterFn: (row, _id, filter: string) => {
      const needle = filter.trim().toLowerCase();
      const r = row.original;
      return [String(r.number), r.name ?? "", ...Object.values(r.cells)].some((v) => v.toLowerCase().includes(needle));
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getRowId: (r) => r.key,
  });

  const setCell = (row: AggregateRow, column: AggregateColumn, value: unknown) => setCellDraft((d) => ({ ...d, [cellKey(row.key, column.key)]: value }));
  const setScore = (row: AggregateRow, text: string) => setScoreDraft((d) => (row.entryId === null ? d : { ...d, [row.entryId]: text }));

  const apply = (entry: Pick<TeacherEntry, "id" | "version" | "score" | "teacher">) => {
    setRows((all) => all.map((r) => (r.entryId === entry.id ? { ...r, version: entry.version, score: r.first ? entry.score : null, teacher: r.rowId ? (entry.teacher.cells[r.rowId] ?? {}) : r.teacher } : r)));
    setCellDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => !rows.some((r) => r.entryId === entry.id && k.startsWith(`${r.key}|`)))) as Record<CellKey, unknown>);
    setScoreDraft((d) => Object.fromEntries(Object.entries(d).filter(([id]) => id !== entry.id)));
  };

  const saveAll = async () => {
    setBusy(true);
    setMessage(null);
    const next: Record<string, Result> = {};
    let saved = 0;
    let conflicts = 0;
    let failed = 0;
    for (const [id, { cells, score, problem }] of changes) {
      if (problem) {
        next[id] = { kind: "error", text: problem };
        failed++;
        continue;
      }
      const body = { ...(cells.length > 0 ? { cells } : {}), ...(score !== undefined ? { score } : {}) };
      const res = await patchJson<{ entry: TeacherEntry }>(`/api/admin/courses/${course.id}/entries/${id}`, body, { headers: { "If-Match": `"${rows.find((r) => r.entryId === id)!.version}"` } });
      if (res.ok) {
        apply(res.data.entry);
        next[id] = { kind: "saved", text: "저장됨" };
        saved++;
      } else if (res.code === "version_conflict") {
        apply(res.extra?.current as TeacherEntry); // 서버의 최신 값으로 되돌리고 이 학생의 입력은 버린다
        next[id] = { kind: "conflict", text: "다른 곳에서 바뀌어 저장하지 못했습니다. 최신 값을 불러왔으니 다시 입력해 주세요." };
        conflicts++;
      } else {
        next[id] = { kind: "error", text: res.message ?? "저장하지 못했습니다. 다시 시도해 주세요." };
        failed++;
      }
    }
    setResults(next);
    setBusy(false);
    setMessage(
      conflicts + failed === 0
        ? { kind: "ok", text: `${saved}명의 점수·교사 열을 저장했습니다.` }
        : { kind: "error", text: `${saved}명 저장, 충돌 ${conflicts}명, 실패 ${failed}명입니다. 표시된 행만 저장되지 않았습니다.` },
    );
  };

  const statuses = [...new Set(aggregate.rows.map((r) => r.status))];
  const disabledFor = (row: AggregateRow) => !editable || !hydrated || busy || row.entryId === null || row.rowId === null;

  const teacherInput = (row: AggregateRow, c: AggregateColumn) => {
    const label = `${row.number}번 ${row.rowLabel === "" ? "" : `${row.rowLabel}행 `}${c.label}`;
    const value = valueOf(row, c.key);
    const disabled = disabledFor(row);
    switch (c.type) {
      case "number": {
        const k = cellKey(row.key, c.key);
        const invalid = k in cellDraft && !checkDraft(c, cellDraft[k], row.teacher[c.key]).ok;
        return <SteadyInput type="text" inputMode="decimal" aria-label={label} aria-invalid={invalid || undefined} disabled={disabled} className={NUMBER_INPUT} value={value === null ? "" : String(value)} onChange={(text) => setCell(row, c, text)} />;
      }
      case "select":
        return (
          <select aria-label={label} disabled={disabled} className={SELECT} value={typeof value === "string" ? value : ""} onChange={(e) => setCell(row, c, e.target.value === "" ? null : e.target.value)}>
            <option value="">-</option>
            {c.options.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        );
      case "checkbox":
        return (
          <label className="inline-flex min-h-touch min-w-touch items-center justify-center">
            <input type="checkbox" aria-label={label} disabled={disabled} className="size-5" checked={value === true} onChange={(e) => setCell(row, c, e.target.checked ? true : null)} />
          </label>
        );
      case "date":
        return <input type="date" aria-label={label} disabled={disabled} className={INPUT} value={typeof value === "string" ? value : ""} onChange={(e) => setCell(row, c, e.target.value === "" ? null : e.target.value)} />;
      case "text":
      case "long_text":
        return <SteadyInput type="text" aria-label={label} disabled={disabled} className={`${INPUT} w-40`} value={typeof value === "string" ? value : ""} onChange={(text) => setCell(row, c, text === "" ? null : text)} />;
      default:
        return <span className="text-fg-muted">-</span>;
    }
  };

  const cellFor = (row: AggregateRow, id: string) => {
    if (id.startsWith("s:")) return row.cells[id.slice(2)] ?? "";
    if (id.startsWith("t:")) return teacherInput(row, teacherCols.find((c) => c.key === id.slice(2))!);
    switch (id) {
      case "number": return row.number;
      case "name": return row.name ?? "-";
      case "status": return row.status;
      case "row": return row.rowLabel;
      case "score":
        return row.first ? (
          <SteadyInput type="text" inputMode="decimal" aria-label={`${row.number}번 총점`} aria-invalid={parseScoreText(scoreOf(row)) === undefined || undefined} disabled={disabledFor(row)} className={NUMBER_INPUT} value={scoreOf(row)} onChange={(text) => setScore(row, text)} />
        ) : null;
      default: {
        const r = results[row.entryId ?? ""];
        return r && row.first ? <span data-testid="row-result" data-kind={r.kind} className={r.kind === "saved" ? "text-fg-muted" : "text-danger"}>{r.text}</span> : null;
      }
    }
  };

  return (
    <>
      <p className="flex flex-wrap items-center gap-x-2">
        <GuardedLink href="/admin/courses" className="inline-flex min-h-touch items-center text-accent underline">강좌 목록</GuardedLink>
        <span aria-hidden>/</span>
        <GuardedLink href={base} className="inline-flex min-h-touch items-center text-accent underline">{courseLabel(course)} {aggregate.templateTitle} 학생 기록</GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{aggregate.templateTitle} 집계 보기</h1>
      <p className="mt-1 text-fg-muted">학생 입력은 읽기만 합니다. 교사 열과 총점만 고쳐서 한 번에 저장할 수 있습니다.</p>
      {course.readOnly && <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">읽기 전용 학년도입니다. 볼 수만 있고 저장할 수 없습니다.</p>}
      <PanelMessage message={message} />

      <section className={`${CARD} mt-6 flex flex-wrap items-center gap-x-6 gap-y-3`}>
        <label className="flex items-center gap-2">
          찾기
          <SteadyInput type="search" value={search} onChange={setSearch} className={INPUT} placeholder="번호·이름·내용" data-testid="aggregate-search" />
        </label>
        <label className="flex items-center gap-2">
          상태
          <select value={status} onChange={(e) => setStatus(e.target.value)} className={SELECT} data-testid="aggregate-status">
            <option value="">전체</option>
            {statuses.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <button type="button" className={BTN_PRIMARY} disabled={!editable || !hydrated || busy || changes.size === 0} onClick={() => void saveAll()} data-testid="aggregate-save">
          일괄 저장{changes.size > 0 ? ` (${changes.size}명)` : ""}
        </button>
        <a href={exportHref} download className={BTN} data-testid="aggregate-export" onClick={(e) => (pass.current ? (pass.current = false) : void checkAndDownload(e))}>엑셀로 내보내기</a>
      </section>

      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-cell" data-testid="aggregate-table">
          <caption className="sr-only">{aggregate.templateTitle} 학생×열 집계</caption>
          <thead>
            {table.getHeaderGroups().map((g) => (
              <tr key={g.id}>
                {g.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  return (
                    <th key={h.id} scope="col" className={TH} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}>
                      {h.column.getCanSort() ? (
                        <button type="button" className="inline-flex min-h-touch items-center gap-1" onClick={h.column.getToggleSortingHandler()}>
                          {flexRender(h.column.columnDef.header, h.getContext())}
                          <span aria-hidden>{sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : ""}</span>
                        </button>
                      ) : (
                        flexRender(h.column.columnDef.header, h.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.length === 0 && (
              <tr><td colSpan={columns.length} className={`${TD} text-fg-muted`}>조건에 맞는 학생이 없습니다.</td></tr>
            )}
            {table.getRowModel().rows.map((r) => (
              <tr key={r.id} data-testid="aggregate-row" data-student={r.original.number} data-result={results[r.original.entryId ?? ""]?.kind}>
                {r.getVisibleCells().map((c) => <td key={c.id} className={TD}>{cellFor(r.original, c.column.id)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
