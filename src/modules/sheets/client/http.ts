// 학생 그리드의 HTTP 연결(ADR 0022 3·5절). api-client의 결과를 자동 저장 모듈이 아는 모양(SendResult)으로 바꾼다.
import { getJson, patchJson, postEmpty, postJson, type ApiFailure, type ApiResult } from "@/lib/api-client";
import type { MissingRequired } from "../cells";
import type { EntryView, MyEntry } from "../entries";
import type { ChangeBody } from "./changes";
import { MESSAGES, type Confirmed, type SaveTransport, type SendResult } from "./autosave";

export const confirmedOf = (view: EntryView): Confirmed => ({ id: view.id, version: view.version, status: view.status, rows: view.data.rows });

function currentOf(failure: ApiFailure): Confirmed | null {
  const current = failure.extra?.current as Partial<EntryView> | undefined;
  if (!current || typeof current.version !== "number" || !current.data?.rows) return null;
  return { id: current.id ?? null, version: current.version, status: current.status ?? "draft", rows: current.data.rows };
}

/** 네트워크 실패·서버 오류·로그인 끊김은 offline(보관하고 다시 시도), 읽기 전용·권한 없음은 locked, 시간 외는 closed, 나머지 400은 rejected. */
export function toSendResult(result: ApiResult<{ entry: EntryView }>): SendResult {
  if (result.ok) return { kind: "ok", entry: confirmedOf(result.data.entry) };
  const message = result.message ?? "저장하지 못했습니다.";
  if (result.status === 0 || result.status >= 500) return { kind: "offline", message: MESSAGES.offline };
  if (result.status === 401) return { kind: "offline", message: "로그인이 끝났습니다. 내용은 이 기기에 보관했고, 다시 로그인하면 저장합니다." };
  if (result.status === 409) {
    if (result.code === "version_conflict") {
      const current = currentOf(result);
      return current ? { kind: "conflict", current } : { kind: "rejected", message };
    }
    if (result.code === "template_stale") return { kind: "template_stale" };
    if (result.code === "read_only") return { kind: "locked", message };
  }
  if (result.status === 423) return { kind: "closed", message: MESSAGES.closed };
  if (result.status === 403) return { kind: "locked", message };
  return { kind: "rejected", message };
}

export function createHttpTransport(courseId: string): SaveTransport {
  return {
    createFirst: async (templateId: string, body: ChangeBody) => toSendResult(await postJson<{ entry: EntryView }>(`/api/courses/${courseId}/templates/${templateId}/entry`, body)),
    patch: async (entryId: string, version: number, body: ChangeBody) =>
      toSendResult(await patchJson<{ entry: EntryView }>(`/api/courses/${courseId}/entries/${entryId}`, body, { "If-Match": `"${version}"` })),
  };
}

export type SubmitResult =
  | { kind: "ok"; entry: Confirmed }
  | { kind: "missing"; message: string; missing: MissingRequired[] }
  | { kind: "error"; message: string };

/** 제출(assessment만). 저장되지 않은 변경이 없을 때(자동 저장이 끝난 뒤) 부른다. */
export async function submitEntry(courseId: string, entryId: string): Promise<SubmitResult> {
  const result = await postEmpty<{ entry: EntryView }>(`/api/courses/${courseId}/entries/${entryId}/submit`);
  if (result.ok) return { kind: "ok", entry: confirmedOf(result.data.entry) };
  if (result.code === "required_missing" && Array.isArray(result.extra?.missing)) {
    return { kind: "missing", message: result.message ?? "필수 항목이 비어 있습니다.", missing: result.extra.missing as MissingRequired[] };
  }
  if (result.status === 0) return { kind: "error", message: "인터넷에 연결되지 않아 제출하지 못했습니다. 연결을 확인하고 다시 눌러 주세요." };
  return { kind: "error", message: result.message ?? "제출하지 못했습니다." };
}

/** 내 강좌의 템플릿별 엔트리(템플릿 다시 읽기·재방문 전송용). 실패하면 null. */
export async function fetchMyEntries(courseId: string): Promise<MyEntry[] | null> {
  const result = await getJson<{ entries: MyEntry[] }>(`/api/courses/${courseId}/entries/mine`);
  return result.ok ? result.data.entries : null;
}
