import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { now } from "@/lib/time";
import { checkLocked, limitTarget, recordFailure, type LimitRule } from "@/modules/auth/rate-limit";

// 학생 열람 기록 쓰기(ADR 0018 1절·2절, 이력 #54). problem_views는 학생 데이터(절대 규칙 2)라 쓰기는 student_id = session.studentId로만 하고,
// 읽는 경로는 만들지 않는다(tests/unit/problem-views-static.test.ts). 교사의 열람 집계는 4단계가 `problem: { unit: { course: { teacherId } } }` 조건으로 만든다.
// 여기의 시각은 열람 시각을 적는 값이다. 열림·닫힘 판정(access.isOpen, 절대 규칙 3)이 아니다.

/** 한 번에 보낼 수 있는 체류 시간과 한 행의 합계 상한: 30분 */
export const DWELL_MAX_MS = 1_800_000;
/** 직전 기록이 끝난 시각에서 이 안에 시작한 열람은 새 행을 만들지 않고 그 행에 합친다 */
export const MERGE_WINDOW_MS = 60_000;
/** 학생당 분당 요청 수(구글 문서 검사와 같은 고정 창 카운터, login_attempts). 넘으면 429 */
export const VIEWS_PER_MINUTE = 30;
const VIEW_RULE: LimitRule = { max: VIEWS_PER_MINUTE, windowMs: 60_000, lockMs: 60_000 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

/** 학생당 분당 한도에서 한 건을 센다. 넘으면 429와 기다릴 초(Retry-After). */
async function takeView(studentId: string, at: Date): Promise<void> {
  const target = limitTarget("student:problem-view", studentId, VIEW_RULE, "problem-view");
  const [used] = await recordFailure([target], at);
  if (used.failCount <= VIEW_RULE.max) return;
  const wait = await checkLocked([target], at);
  throw new HttpError(429, "열람 기록을 너무 자주 보냈습니다. 잠시 후 다시 시도해 주세요.", "too_many_views", {
    "Retry-After": String(wait?.retryAfterSeconds ?? VIEW_RULE.lockMs / 1000),
  });
}

/**
 * 열람 한 건을 기록한다. dwellMs는 0~30분으로 자른 뒤 반올림한다(호출한 라우트가 숫자인지는 이미 확인했다).
 * 순서: 형식 → 분당 한도 → 문항 확인(이 강좌의 문항이 아니거나 없으면 403, 이 강좌의 미공개 문항이면 404) → 합산 또는 새 행.
 * opened_at = 수신 시각(at) − dwellMs: 클라이언트 시계를 믿지 않는다.
 * 같은 학생·문항 쌍은 어드바이저리 잠금으로 직렬화하므로 동시 요청이 행을 둘 만들지 않는다.
 */
export async function recordProblemView(studentId: string, courseId: string, problemId: string, dwellMs: number, at: Date = now()): Promise<void> {
  if (!UUID.test(problemId)) throw forbidden();
  await takeView(studentId, at);

  const problem = await db.problem.findUnique({ where: { id: problemId }, select: { published: true, unit: { select: { courseId: true } } } });
  if (!problem || problem.unit.courseId !== courseId) throw forbidden();
  if (!problem.published) throw new HttpError(404, "문항을 찾을 수 없습니다.");

  const dwell = Math.round(Math.min(Math.max(dwellMs, 0), DWELL_MAX_MS));
  const openedAt = new Date(at.getTime() - dwell);
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${studentId}:${problemId}`}, 0))`;
    const previous = await tx.problemView.findFirst({
      where: { studentId, problemId },
      orderBy: [{ openedAt: "desc" }, { id: "desc" }],
      select: { id: true, openedAt: true, dwellMs: true },
    });
    if (previous && openedAt.getTime() - (previous.openedAt.getTime() + previous.dwellMs) <= MERGE_WINDOW_MS) {
      await tx.problemView.update({ where: { id: previous.id }, data: { dwellMs: Math.min(previous.dwellMs + dwell, DWELL_MAX_MS) } });
      return;
    }
    await tx.problemView.create({ data: { studentId, problemId, openedAt, dwellMs: dwell } });
  });
}
