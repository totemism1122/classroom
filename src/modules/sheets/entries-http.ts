import { HttpError } from "@/lib/errors";
import { jsonNoStore } from "@/modules/courses/http";

// 엔트리 라우트의 공통 HTTP 도우미(ADR 0022 3절). 본문 한도는 data_json 상한(1MiB)에 요청 봉투 여유를 더한 값이다.
export const ENTRY_BODY_MAX_BYTES = 1024 * 1024 + 16 * 1024;

const IF_MATCH = /^"(\d{1,10})"$/;

/** `If-Match: "<version>"`(따옴표 포함 한 값). 없거나 모양이 틀리면 400 if_match_required. */
export function parseIfMatch(req: Request): number {
  const version = IF_MATCH.exec(req.headers.get("if-match") ?? "");
  if (!version || Number(version[1]) > 2_147_483_647) {
    throw new HttpError(400, 'If-Match 헤더에 읽은 버전을 "<버전>" 형식으로 보내야 합니다.', "if_match_required");
  }
  return Number(version[1]);
}

/** 있으면 같은 규칙으로 읽고, 없으면 null(제출처럼 서버의 현재 상태에 거는 요청). */
export const parseOptionalIfMatch = (req: Request): number | null => (req.headers.has("if-match") ? parseIfMatch(req) : null);

/** `{ entry }` 응답과 `ETag: "<version>"`. */
export function entryResponse(entry: { version: number }, status = 200): Response {
  const res = jsonNoStore({ entry }, status);
  res.headers.set("ETag", `"${entry.version}"`);
  return res;
}

/** 화면이 기대하는 학생 id를 싣는 요청 헤더(ADR 0022 2절 M1). */
export const STUDENT_ID_HEADER = "x-student-id";

/**
 * 한 브라우저의 여러 탭은 세션 쿠키를 공유하므로, 다른 탭에서 학생이 바뀌면 이 요청의 세션 학생이 화면의 학생과 달라진다.
 * 헤더가 없으면 400 student_id_required, 세션의 학생과 다르면 409 session_changed다. 가드(와 같은 사이트 검사) 바로 뒤, 어떤 조회·쓰기보다 앞에서 부른다.
 */
export function assertExpectedStudent(req: Request, studentId: string): void {
  const expected = req.headers.get(STUDENT_ID_HEADER);
  if (expected === null || expected === "") throw new HttpError(400, "화면이 기대하는 학생 id(X-Student-Id 헤더)가 필요합니다.", "student_id_required");
  if (expected.toLowerCase() !== studentId.toLowerCase()) throw new HttpError(409, "다른 학생으로 로그인되어 있습니다. 새로 고침하세요.", "session_changed");
}
