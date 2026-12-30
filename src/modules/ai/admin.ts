import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { fromDateColumn, now as currentTime } from "@/lib/time";
import { record } from "@/modules/audit";
import { invalid, onlyKeys } from "@/modules/courses/input";
import { assertWritable, loadOwnCourse, lockCourse } from "@/modules/courses/scope";
import { getBudgetSnapshot, lockAiGlobal, readAiLimits, serverAiLimits, syncBudgetMarks, type BudgetSnapshot } from "./budget";
import { maxSettableBudgetUsd, resolveAiLimits, type AiLimits, type StoredAiLimits } from "./budget-calc";
import { AI_BUDGET_CEILING_USD, AI_EXTRA_PROMPT_MAX_CHARS, AI_STUDENT_DAILY_LIMIT_MAX } from "./constants";
import { monthStartOf } from "./state";

// 교사·owner용 AI 설정·기록(이슈 151, ADR 0024 1·3·6절).
// 강좌 설정과 기록은 requireTeacher(courseId)를 통과한 teacherId로 다시 소유 조건(`course: { teacherId }`)을 건다(절대 규칙 2, owner도 남의 강좌는 403).
// 학생 일일 한도·월 예산은 owner만 학교 전체 값으로 바꾼다(ADR 0039). 모델은 코드 상수라 바꾸지 않는다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

export const DEFAULT_THREAD_LIMIT = 20;
export const MAX_THREAD_LIMIT = 50;
/** 목록에 보이는 첫 질문 미리보기 길이 */
const PREVIEW_CHARS = 80;

// ---- 강좌 AI 설정 ----

export type CourseAiSettings = {
  enabled: boolean;
  extraPrompt: string;
  extraPromptMax: number;
  /** 학교 설정의 유효값(ADR 0039). 읽기 전용 표시다. */
  studentDailyLimit: number;
  /** 학교 전체 AI가 지금 켜져 있는가(owner 스위치와 예산 차단). 꺼져 있으면 이 강좌를 켜도 질문할 수 없다. */
  schoolEnabled: boolean;
};

/** 학교 전체 켜짐: ai_global 행이 없으면 켜짐이고, owner가 껐거나 이번 달 예산이 소진되면 꺼짐. */
async function schoolState(at: Date): Promise<{ enabled: boolean; stoppedByBudget: boolean }> {
  const row = await db.aiGlobal.findUnique({ where: { id: 1 }, select: { enabled: true, budgetStoppedMonth: true } });
  const stoppedByBudget = row?.budgetStoppedMonth != null && fromDateColumn(row.budgetStoppedMonth) === monthStartOf(at);
  return { enabled: row?.enabled ?? true, stoppedByBudget };
}

export async function getCourseAiSettings(teacherId: string, courseId: string, at: Date = currentTime()): Promise<CourseAiSettings> {
  await loadOwnCourse(teacherId, courseId);
  const [row, school, { effective }] = await Promise.all([
    db.aiSettings.findFirst({ where: { courseId, course: { teacherId } }, select: { enabled: true, extraPrompt: true } }),
    schoolState(at),
    readAiLimits(),
  ]);
  return {
    enabled: row?.enabled ?? false,
    extraPrompt: row?.extraPrompt ?? "",
    extraPromptMax: AI_EXTRA_PROMPT_MAX_CHARS,
    studentDailyLimit: effective.studentDailyLimit,
    schoolEnabled: school.enabled && !school.stoppedByBudget,
  };
}

export type CourseAiSettingsInput = { enabled: boolean; extraPrompt: string };

/** 본문 `{enabled, extraPrompt}`. 지침은 NFC·앞뒤 공백 제거 후 2000자 이하이고 줄바꿈·탭 말고 제어 문자가 없어야 한다(DB CHECK와 같은 상한). */
export function parseCourseAiSettings(body: Record<string, unknown>): CourseAiSettingsInput {
  onlyKeys(body, ["enabled", "extraPrompt"]);
  if (typeof body.enabled !== "boolean") throw invalid("enabled는 true 또는 false여야 합니다.");
  if (typeof body.extraPrompt !== "string") throw invalid("추가 지침은 글자여야 합니다.");
  const extraPrompt = body.extraPrompt.normalize("NFC").trim();
  if ([...extraPrompt].length > AI_EXTRA_PROMPT_MAX_CHARS || /(?![\n\t])\p{Cc}/u.test(extraPrompt)) {
    throw invalid(`추가 지침은 ${AI_EXTRA_PROMPT_MAX_CHARS}자 이하의 글자여야 합니다.`);
  }
  return { enabled: body.enabled, extraPrompt };
}

export async function saveCourseAiSettings(teacherId: string, courseId: string, input: CourseAiSettingsInput): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockCourse(tx, courseId);
    assertWritable(await loadOwnCourse(teacherId, courseId, tx));
    await tx.aiSettings.upsert({
      where: { courseId },
      create: { courseId, enabled: input.enabled, extraPrompt: input.extraPrompt },
      update: { enabled: input.enabled, extraPrompt: input.extraPrompt },
    });
    // 지침 본문은 감사 기록에 싣지 않는다(길이만).
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "ai.settings", target: courseId, meta: { enabled: input.enabled, extraPromptLength: [...input.extraPrompt].length } }, tx);
  });
}

// ---- 내 강좌 질문 기록 ----

export type ThreadSummary = {
  id: string;
  createdAt: string;
  studentNumber: number;
  studentName: string | null;
  problemPreview: string | null;
  preview: string;
  messageCount: number;
};

export type ThreadPage = { items: ThreadSummary[]; nextCursor: string | null };
export type ThreadQuery = { cursor: string | null; limit: number };

const invalidCursor = () => invalid("cursor가 올바르지 않습니다.");
const encodeCursor = (row: { createdAt: Date; id: string }) => Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString("base64url");

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [iso, id, ...rest] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const createdAt = new Date(iso ?? "");
  if (rest.length > 0 || id === undefined || !UUID.test(id) || Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) throw invalidCursor();
  return { createdAt, id };
}

/** 질의 문자열 `?cursor=&limit=`. limit 기본 20, 1~50. */
export function parseThreadQuery(params: URLSearchParams): ThreadQuery {
  const rawLimit = params.get("limit");
  let limit = DEFAULT_THREAD_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_THREAD_LIMIT) throw invalid(`limit은 1~${MAX_THREAD_LIMIT} 사이의 정수여야 합니다.`);
    limit = Number(rawLimit);
  }
  const cursor = params.get("cursor");
  if (cursor !== null) decodeCursor(cursor);
  return { cursor, limit };
}

const snippet = (text: string) => {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join("")}…` : chars.join("");
};

/** 내 강좌 학생들의 질문 스레드(최근 것부터). 소유 교사 조건은 `course: { teacherId }`다(절대 규칙 2). 남의 강좌는 403. */
export async function listCourseThreads(teacherId: string, courseId: string, query: ThreadQuery): Promise<ThreadPage> {
  await loadOwnCourse(teacherId, courseId);
  const filters: Prisma.AiThreadWhereInput[] = [{ courseId, course: { teacherId } }];
  if (query.cursor !== null) {
    const { createdAt, id } = decodeCursor(query.cursor);
    filters.push({ OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] });
  }
  const ownMessages = { course: { teacherId } } satisfies Prisma.AiMessageWhereInput;
  const rows = await db.aiThread.findMany({
    where: { AND: filters },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    select: {
      id: true,
      createdAt: true,
      student: { select: { number: true, name: true } },
      problem: { select: { bodyMd: true } },
      _count: { select: { messages: { where: ownMessages } } },
      // 목록은 첫 질문 미리보기만 읽는다(스레드의 첫 메시지는 학생 질문이다).
      messages: { where: ownMessages, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 1, select: { content: true } },
    },
  });
  const page = rows.slice(0, query.limit);
  return {
    items: page.map((row) => {
      return {
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        studentNumber: row.student.number,
        studentName: row.student.name,
        problemPreview: row.problem ? snippet(row.problem.bodyMd) : null,
        preview: row.messages[0] ? snippet(row.messages[0].content) : "",
        messageCount: row._count.messages,
      };
    }),
    nextCursor: rows.length > query.limit ? encodeCursor(page[page.length - 1]) : null,
  };
}

export type ThreadDetail = ThreadSummary & { problemBody: string | null; messages: { id: string; role: "user" | "assistant"; content: string; createdAt: string }[] };

/** 스레드 한 건과 메시지(오래된 것부터). 비용·토큰은 내보내지 않는다. 내 강좌의 것이 아니거나 없으면 같은 403. */
export async function getCourseThread(teacherId: string, courseId: string, threadId: string): Promise<ThreadDetail> {
  await loadOwnCourse(teacherId, courseId);
  if (!UUID.test(threadId)) throw forbidden();
  const row = await db.aiThread.findFirst({
    where: { id: threadId, courseId, course: { teacherId } },
    select: {
      id: true,
      createdAt: true,
      student: { select: { number: true, name: true } },
      problem: { select: { bodyMd: true } },
      messages: { where: { course: { teacherId } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, role: true, content: true, createdAt: true } },
    },
  });
  if (!row) throw forbidden();
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    studentNumber: row.student.number,
    studentName: row.student.name,
    problemPreview: row.problem ? snippet(row.problem.bodyMd) : null,
    problemBody: row.problem?.bodyMd ?? null,
    preview: row.messages[0] ? snippet(row.messages[0].content) : "",
    messageCount: row.messages.length,
    messages: row.messages.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt.toISOString() })),
  };
}

// ---- 학교 전체(owner) ----

export type GlobalAi = {
  /** owner의 스위치(예산 차단과 별개) */
  enabled: boolean;
  /** 이번 달 예산 소진으로 자동 차단 중인가(다음 달 1일에 재개) */
  stoppedByBudget: boolean;
  /** 지금 학생이 질문할 수 있는 학교 상태: enabled이고 예산 차단이 아님 */
  active: boolean;
  studentDailyLimit: number;
  /** owner가 저장한 값(null = 서버 기본값)과 서버 기본값. 유효값은 studentDailyLimit과 budget.budgetUsd다. */
  limits: { stored: StoredAiLimits; server: AiLimits };
  budget: BudgetSnapshot;
};

export async function getGlobalAi(at: Date = currentTime()): Promise<GlobalAi> {
  const [school, budget, { stored, server, effective }] = await Promise.all([schoolState(at), getBudgetSnapshot(at), readAiLimits()]);
  return {
    enabled: school.enabled,
    stoppedByBudget: school.stoppedByBudget,
    active: school.enabled && !school.stoppedByBudget,
    studentDailyLimit: effective.studentDailyLimit,
    limits: { stored, server },
    budget,
  };
}

/** 본문 `{enabled}` */
export function parseGlobalAi(body: Record<string, unknown>): { enabled: boolean } {
  onlyKeys(body, ["enabled"]);
  if (typeof body.enabled !== "boolean") throw invalid("enabled는 true 또는 false여야 합니다.");
  return { enabled: body.enabled };
}

/** owner의 켜기·끄기. 예산 차단 열(budget_stopped_month)은 건드리지 않는다(ADR 0024 3절: 수동 끄기와 별개). */
export async function setGlobalAiEnabled(ownerId: string, enabled: boolean): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.aiGlobal.upsert({ where: { id: 1 }, create: { id: 1, enabled }, update: { enabled } });
    await record({ actorType: "teacher", actorId: ownerId, action: "ai.global", target: "ai_global", meta: { enabled } }, tx);
  });
}

export type AiLimitsInput = StoredAiLimits & { expected: StoredAiLimits };

function limitValue(value: unknown, max: number, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw invalid(`${label}은(는) 1부터 ${max}까지의 정수여야 합니다.`);
  return value;
}

function limitPair(body: Record<string, unknown>): StoredAiLimits {
  return {
    monthlyBudgetUsd: limitValue(body.monthlyBudgetUsd, AI_BUDGET_CEILING_USD, "월 예산"),
    studentDailyLimit: limitValue(body.studentDailyLimit, AI_STUDENT_DAILY_LIMIT_MAX, "하루 질문 횟수"),
  };
}

/** 본문 `{monthlyBudgetUsd, studentDailyLimit, expected}`. 값은 정수 또는 null(서버 기본값), expected는 화면이 본 저장값 두 개다. */
export function parseAiLimits(body: Record<string, unknown>): AiLimitsInput {
  onlyKeys(body, ["monthlyBudgetUsd", "studentDailyLimit", "expected"]);
  const { expected } = body;
  if (typeof expected !== "object" || expected === null || Array.isArray(expected)) throw invalid("화면이 본 값(expected)이 필요합니다.");
  onlyKeys(expected as Record<string, unknown>, ["monthlyBudgetUsd", "studentDailyLimit"]);
  return { ...limitPair(body), expected: limitPair(expected as Record<string, unknown>) };
}

/**
 * owner의 한도 바꾸기(ADR 0039). ai_global 행을 잠근 뒤 expected를 비교하고(다르면 409), 유효 예산이 달라지면
 * 같은 트랜잭션에서 80%·100% 표지를 맞춘다(올렸으면 다시 연다). 진행 중인 질문은 그대로이고 새 값은 다음 검사부터다.
 */
export async function setAiLimits(ownerId: string, { expected, ...next }: AiLimitsInput, at: Date = currentTime()): Promise<void> {
  await db.$transaction(async (tx) => {
    const before = await lockAiGlobal(tx);
    if (before.monthlyBudgetUsd !== expected.monthlyBudgetUsd || before.studentDailyLimit !== expected.studentDailyLimit) {
      throw new HttpError(409, "그 사이 다른 화면에서 한도를 바꿨습니다. 새 값을 확인하고 다시 저장해 주세요.", "conflict");
    }
    const server = serverAiLimits();
    const max = maxSettableBudgetUsd(server);
    if (next.monthlyBudgetUsd !== null && next.monthlyBudgetUsd !== before.monthlyBudgetUsd && next.monthlyBudgetUsd > max) {
      throw invalid(`월 예산은 서버 설정($${server.monthlyBudgetUsd})보다 높일 수 없습니다.`);
    }
    await tx.aiGlobal.update({ where: { id: 1 }, data: next });
    const old = resolveAiLimits(before, server).monthlyBudgetUsd;
    const budget = resolveAiLimits(next, server).monthlyBudgetUsd;
    if (budget !== old) await syncBudgetMarks(tx, at, budget, { reopen: budget > old });
    await record(
      {
        actorType: "teacher",
        actorId: ownerId,
        action: "ai.limits",
        target: "ai_global",
        meta: { budgetFrom: before.monthlyBudgetUsd, budgetTo: next.monthlyBudgetUsd, limitFrom: before.studentDailyLimit, limitTo: next.studentDailyLimit },
      },
      tx,
    );
  });
}
