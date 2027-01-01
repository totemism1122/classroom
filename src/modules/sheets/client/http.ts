// 학생 그리드의 HTTP 연결(ADR 0022 3·5절). api-client의 결과를 자동 저장 모듈이 아는 모양(SendResult)으로 바꾼다.
// 모든 요청에 화면이 기대하는 학생 id(X-Student-Id)를 싣는다: 다른 탭에서 학생이 바뀌었으면 서버가 409 session_changed로 거부한다(M1).
import { trackWrite } from "@/lib/student-writes";
import { getJson, patchJson, postEmpty, postJson, type ApiFailure, type ApiResult } from "@/lib/api-client";
import type { MissingRequired } from "../cells";
import type { EntryView, MyEntry, NoteView } from "../entries";
import type { ChangeBody, RowData } from "./changes";
import { MESSAGES, type Confirmed, type DeadlineCheck, type SaveTransport, type SendResult } from "./autosave";

export const confirmedOf = (view: EntryView): Confirmed => ({ id: view.id, version: view.version, status: view.status, submittedAt: view.submittedAt, rows: view.data.rows });

const studentHeader = (studentId: string) => ({ "X-Student-Id": studentId });

function currentOf(failure: ApiFailure): Confirmed | null {
  const current = failure.extra?.current as Partial<EntryView> | undefined;
  if (!current || typeof current.version !== "number" || !current.data?.rows) return null;
  return { id: current.id ?? null, version: current.version, status: current.status ?? "draft", submittedAt: current.submittedAt, rows: current.data.rows };
}

/**
 * 네트워크 실패·서버 오류·로그인 끊김은 offline(보관하고 다시 시도), 세션의 학생이 바뀌면 session_changed, 시간 외·게시 취소·읽기 전용·그 밖의 403은 closed(보관하고 멈춤),
 * 제출·채점된 엔트리(403 entry_locked)는 locked(보관분 폐기), 셀 값 오류는 invalid_cells(템플릿이 바뀜), 나머지 400·413은 rejected.
 */
export function toSendResult(result: ApiResult<{ entry: EntryView }>): SendResult {
  if (result.ok) return { kind: "ok", entry: confirmedOf(result.data.entry) };
  const message = result.message ?? "저장하지 못했습니다.";
  if (result.status === 0 || result.status >= 500) return { kind: "offline", message: MESSAGES.offline };
  if (result.status === 401) return { kind: "offline", message: MESSAGES.loggedOut };
  if (result.status === 409) {
    if (result.code === "session_changed") return { kind: "session_changed", message: MESSAGES.sessionChanged };
    if (result.code === "version_conflict") {
      const current = currentOf(result);
      return current ? { kind: "conflict", current } : { kind: "rejected", message };
    }
    if (result.code === "template_stale") return { kind: "template_stale" };
    if (result.code === "read_only") return { kind: "closed", message };
  }
  if (result.status === 423) return result.code === "deadline_passed" ? { kind: "deadline", message: MESSAGES.deadline } : { kind: "closed", message: MESSAGES.closed };
  if (result.status === 403) {
    if (result.code === "entry_locked") return { kind: "locked", message };
    if (result.code === "teacher_only_column") return { kind: "invalid_cells", message };
    return { kind: "closed", message };
  }
  if (result.status === 400 && result.code === "invalid_attachment") {
    const ids = Array.isArray(result.extra?.invalid) ? result.extra.invalid.filter((v): v is string => typeof v === "string") : [];
    return ids.length > 0 ? { kind: "invalid_attachments", ids, message } : { kind: "rejected", message };
  }
  if (result.status === 400 && result.code === "invalid_problem_ref") {
    const ids = Array.isArray(result.extra?.invalid) ? result.extra.invalid.filter((v): v is string => typeof v === "string") : [];
    return ids.length > 0 ? { kind: "invalid_problems", ids, message } : { kind: "rejected", message };
  }
  if (result.status === 400 && result.code === "invalid_request") return { kind: "invalid_cells", message };
  return { kind: "rejected", message };
}

/**
 * `onNotes`는 확인된 쓰기 응답과 409의 current가 싣은 셀 메모(서버가 결정 D로 이미 거른 것)를 알린다: 화면이 포트폴리오의 새 메모·채점 직후의 메모를 다시 읽지 않고 보인다.
 */
export function createHttpTransport(courseId: string, studentId: string, onNotes?: (notes: NoteView[]) => void): SaveTransport {
  const headers = studentHeader(studentId);
  const report = (result: ApiResult<{ entry: EntryView }>) => {
    const view = result.ok ? result.data.entry : (result.extra?.current as Partial<EntryView> | undefined);
    if (onNotes && Array.isArray(view?.notes)) onNotes(view.notes);
    return toSendResult(result);
  };
  return {
    createFirst: async (templateId: string, body: ChangeBody, signal?: AbortSignal) =>
      report(await trackWrite(studentId, courseId, postJson<{ entry: EntryView }>(`/api/courses/${courseId}/templates/${templateId}/entry`, body, { headers, signal }))),
    patch: async (entryId: string, version: number, body: ChangeBody, signal?: AbortSignal) =>
      report(await trackWrite(studentId, courseId, patchJson<{ entry: EntryView }>(`/api/courses/${courseId}/entries/${entryId}`, body, { headers: { ...headers, "If-Match": `"${version}"` }, signal }))),
  };
}

export type SubmitResult =
  | { kind: "ok"; entry: Confirmed }
  | { kind: "missing"; message: string; missing: MissingRequired[] }
  /** 확인한 버전 뒤에 서버 내용이 바뀌었다(다른 곳에서 저장). current로 기준을 바꾸고 다시 확인해야 한다. */
  | { kind: "conflict"; current: Confirmed }
  | { kind: "session_changed" }
  /** 처리됐는지 알 수 없거나(연결 끊김·5xx·본문 없는 성공) 이미 제출·채점된 기록이다(entry_locked): 지금 상태를 읽어 확인해야 한다. */
  | { kind: "unknown" }
  /** 서버가 분명히 거부했다. message는 서버의 문장이다. */
  | { kind: "error"; message: string };

/** 제출(assessment만). 저장되지 않은 변경이 없을 때(자동 저장이 끝난 뒤) 부른다. `version`은 화면이 확인한 버전(If-Match)이다. */
export async function submitEntry(courseId: string, studentId: string, entryId: string, version: number, signal?: AbortSignal): Promise<SubmitResult> {
  const result = await trackWrite(studentId, courseId, postEmpty<{ entry: EntryView }>(`/api/courses/${courseId}/entries/${entryId}/submit`, { headers: { ...studentHeader(studentId), "If-Match": `"${version}"` }, signal }));
  if (result.ok) return result.data?.entry ? { kind: "ok", entry: confirmedOf(result.data.entry) } : { kind: "unknown" };
  if (result.code === "session_changed") return { kind: "session_changed" };
  if (result.code === "required_missing" && Array.isArray(result.extra?.missing)) {
    return { kind: "missing", message: result.message ?? "필수 항목이 비어 있습니다.", missing: result.extra.missing as MissingRequired[] };
  }
  if (result.status === 409 && result.code === "version_conflict") {
    const current = currentOf(result);
    if (current) return { kind: "conflict", current };
  }
  if (result.status === 0 || result.status >= 500 || result.code === "entry_locked") return { kind: "unknown" };
  return { kind: "error", message: result.message ?? "제출하지 못했습니다." };
}

export type MyEntriesResult = { kind: "ok"; entries: MyEntry[] } | { kind: "session_changed" } | { kind: "unauthorized" } | { kind: "error" };

/** 내 강좌의 템플릿별 엔트리(마운트 때 최신 읽기·템플릿 다시 읽기·재방문 전송용). */
export async function fetchMyEntries(courseId: string, studentId: string, signal?: AbortSignal): Promise<MyEntriesResult> {
  const result = await getJson<{ entries: MyEntry[] }>(`/api/courses/${courseId}/entries/mine`, { headers: studentHeader(studentId), signal });
  if (result.ok) return { kind: "ok", entries: result.data.entries };
  if (result.code === "session_changed") return { kind: "session_changed" };
  return result.status === 401 ? { kind: "unauthorized" } : { kind: "error" };
}

/** 마감 전인지 묻는 말(checkDeadline)의 결과로 바꾼다. */
export function toDeadlineCheck(result: MyEntriesResult, templateId: string): DeadlineCheck {
  if (result.kind === "session_changed" || result.kind === "unauthorized") return { kind: result.kind };
  if (result.kind !== "ok") return { kind: "unreachable" };
  const mine = result.entries.find((e) => e.template.id === templateId);
  return mine ? { kind: "found", entry: confirmedOf(mine.entry), duePassed: mine.duePassed } : { kind: "missing" };
}

// ---- 이전 저장본(ADR 0035) ----

export type VersionItem = { id: string; savedAt: string; submitted: boolean; beforeRestore: boolean };
export type VersionPreview = {
  /** 지금 엔트리의 version(되돌리기의 If-Match) */
  version: number;
  savedAt: string;
  /** 되돌린 결과 */
  rows: RowData[];
  skipped: { rowNumber: number; label: string; reason: string }[];
  rowNotes: Record<string, "kept" | "recreated" | "photo">;
  changedCells: { rowId: string; key: string }[];
  /** 지워지는 행의 지금 번호 */
  removedRows: number[];
  addedRows: number;
  reordered: boolean;
  tooManyRows: boolean;
  tooLarge: boolean;
};

const versionsPath = (courseId: string, entryId: string) => `/api/courses/${courseId}/entries/${entryId}/versions`;

export const fetchVersions = (courseId: string, studentId: string, entryId: string) => getJson<{ versions: VersionItem[] }>(versionsPath(courseId, entryId), { headers: studentHeader(studentId) });

export const fetchVersion = (courseId: string, studentId: string, entryId: string, versionId: string) => getJson<VersionPreview>(`${versionsPath(courseId, entryId)}/${versionId}`, { headers: studentHeader(studentId) });

export type RestoreResult =
  | { kind: "ok"; entry: EntryView }
  /** 409(그사이 바뀜)와 답을 잃은 경우: 다시 보내지 않고 서버의 지금 내용을 읽는다 */
  | { kind: "conflict" }
  | { kind: "unknown" }
  | { kind: "session_changed" }
  | { kind: "error"; message: string };

export async function restoreEntry(courseId: string, studentId: string, entryId: string, versionId: string, version: number): Promise<RestoreResult> {
  const result = await trackWrite(studentId, courseId, postEmpty<{ entry: EntryView }>(`${versionsPath(courseId, entryId)}/${versionId}/restore`, { headers: { ...studentHeader(studentId), "If-Match": `"${version}"` } }));
  if (result.ok) return { kind: "ok", entry: result.data.entry };
  if (result.code === "session_changed") return { kind: "session_changed" };
  if (result.code === "version_conflict") return { kind: "conflict" };
  if (result.status === 0 || result.status >= 500) return { kind: "unknown" };
  return { kind: "error", message: result.message ?? "되돌리지 못했습니다." };
}
