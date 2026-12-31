import { randomUUID } from "node:crypto";
import { withJosa } from "@/lib/josa";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { now as currentTime } from "@/lib/time";
import { bodyId, invalid, onlyKeys } from "@/modules/courses/input";
import { settleUsage } from "./budget";
import { AiNotBilledError, getAiClient, type AiClient } from "./client";
import { AI_BLOCKED_TEXT, AI_HISTORY_TURNS, AI_MAX_OUTPUT_TOKENS, AI_QUESTION_MAX_CHARS, AI_WORK_MAX_CHARS } from "./constants";
import { reserveAiCall, type AiLimitCheck } from "./limits";
import { costUsd, EMPTY_USAGE, estimateRequestCostUsd, totalInputTokens, type AiUsage } from "./pricing";
import { buildMessages, buildSystem, type AiChatMessage } from "./prompt";
import { isAiEnabled, isAiSwitchedOn } from "./state";

// AI 질답 서비스(이슈 149, ADR 0004·0024). 호출 전 검사 순서(ADR 0024 3절):
// 라우트가 가드 바로 뒤에서 isOpen(423, 정적 시험이 모양을 강제한다)과 isAssessmentSession(423)을 먼저 확인한다. 이어서 형식 → 소유자 조건(내 스레드·이 강좌의 공개 문항, 아니면 403) → AI 켜짐(403 ai_disabled) → 한도 예약(429, limits.ts) → Anthropic 스트리밍 → 기록·예약 해제.
// 기록은 마지막에 한 트랜잭션이다: 스레드(새 것이면)·질문·답·ai_usage_daily 가산. 답이 한 글자도 없어도 요청이 API에 도착했을 수 있으면 질문은 남기고(하루 횟수에 든다) 비용을 더한다.
// 연결 실패·API의 거절(AiNotBilledError)만 아무것도 남기지 않는다.
// 학생 이름·번호는 프롬프트에 넣지 않는다(prompt.ts는 학생 정보를 입력으로 받지 않는다).

const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

export type AskDeps = { getClient: () => AiClient; reserve: AiLimitCheck; now: () => Date };
export const DEFAULT_DEPS: AskDeps = { getClient: getAiClient, reserve: reserveAiCall, now: currentTime };

export type AskInput = { message: string; problemId: string | null; threadId: string | null; work: string | null };

/** 본문 검사. 새 질답은 problemId, 이어 가기는 threadId(문항은 스레드가 가진다). 둘 다·둘 다 없음은 400. */
export function parseAskInput(body: Record<string, unknown>): AskInput {
  onlyKeys(body, ["message", "problemId", "threadId", "work"]);
  const text = (key: string, label: string, max: number, required: boolean): string | null => {
    const value = body[key];
    if (value === undefined || value === null) {
      if (required) throw invalid(`${withJosa(label, "을/를")} 입력해 주세요.`);
      return null;
    }
    const trimmed = typeof value === "string" ? value.normalize("NFC").trim() : "";
    if (typeof value !== "string" || [...trimmed].length > max || /(?![\n\t])\p{Cc}/u.test(trimmed)) throw invalid(`${withJosa(label, "은/는")} ${max}자 이하의 글자여야 합니다.`);
    if (trimmed === "") {
      if (required) throw invalid(`${withJosa(label, "을/를")} 입력해 주세요.`);
      return null;
    }
    return trimmed;
  };
  const message = text("message", "질문", AI_QUESTION_MAX_CHARS, true)!;
  const work = text("work", "풀이", AI_WORK_MAX_CHARS, false);
  const hasProblem = body.problemId !== undefined && body.problemId !== null;
  const hasThread = body.threadId !== undefined && body.threadId !== null;
  if (hasProblem === hasThread) throw invalid("문항(problemId) 또는 이어 갈 질답(threadId) 중 하나만 보내 주세요.");
  return {
    message,
    work,
    problemId: hasProblem ? bodyId(body.problemId, "problemId") : null,
    threadId: hasThread ? bodyId(body.threadId, "threadId") : null,
  };
}

export type AskEvent =
  | { type: "text"; text: string }
  /** threadId는 기록이 끝난 뒤에만 알린다(DB에 없는 id를 화면이 이어 가기에 쓰면 403이 된다). */
  | { type: "done"; threadId: string }
  /** threadId는 이 질문이 기록됐을 때만 있다. 없으면 DB에 남지 않았다(다시 보내도 된다). */
  | { type: "error"; code: string; message: string; threadId?: string };

const findOpenProblem = (courseId: string, problemId: string) => db.problem.findFirst({ where: { id: problemId, published: true, unit: { courseId } }, select: { bodyMd: true } });

export type PreparedAsk = {
  /** 스트림을 끝까지 소비하고 기록한다. 호출한 쪽(라우트)이 끊겨도 끝까지 돈다(API가 보고하는 사용량을 예산에 넣어야 한다). */
  run: (send: (event: AskEvent) => void) => Promise<void>;
};

/** 검사를 모두 마치고 스트리밍 준비를 한다. 여기서 던지는 HttpError는 SSE가 시작되기 전의 일반 오류 응답이 된다. */
export async function prepareAsk(student: { studentId: string; courseId: string }, input: AskInput, deps: AskDeps = DEFAULT_DEPS): Promise<PreparedAsk> {
  const { studentId, courseId } = student;

  // 소유자 조건(절대 규칙 2): 이어 가는 스레드는 내 것·이 강좌 것이고, 새 스레드의 문항은 이 강좌의 공개 문항이다. 아니면 모두 같은 403.
  let problem: { bodyMd: string } | null;
  let problemId: string | null;
  let history: AiChatMessage[] = [];
  let lastMessageAt: Date | null = null;
  const isNew = input.threadId === null;
  const threadId = input.threadId ?? randomUUID();
  if (input.threadId !== null) {
    const thread = await db.aiThread.findFirst({ where: { id: input.threadId, studentId, courseId }, select: { problemId: true } });
    if (!thread) throw forbidden();
    problemId = thread.problemId;
    problem = problemId === null ? null : await findOpenProblem(courseId, problemId);
    const recent = await db.aiMessage.findMany({
      where: { threadId: input.threadId, studentId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: AI_HISTORY_TURNS * 2,
      select: { role: true, content: true },
    });
    history = recent.reverse();
    lastMessageAt = (await db.aiMessage.findFirst({ where: { threadId: input.threadId, studentId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } }))?.createdAt ?? null;
  } else {
    problemId = input.problemId;
    problem = await findOpenProblem(courseId, problemId!);
    if (!problem) throw forbidden();
  }

  const now = deps.now();
  if (!(await isAiEnabled(courseId, now))) {
    // 켜져 있는데 못 쓰면 이번 달 예산 소진이다.
    const message = (await isAiSwitchedOn(courseId)) ? AI_BLOCKED_TEXT.monthly_budget : "AI 질문을 쓸 수 없습니다.";
    throw new HttpError(403, message, "ai_disabled");
  }
  // 대화 순서: 질문 시각은 스레드의 마지막 메시지보다 늦어야 한다(시계 오차·겹친 요청이 이어 묻기의 순서를 뒤집지 않게).
  const at = lastMessageAt === null ? now : new Date(Math.max(now.getTime(), lastMessageAt.getTime() + 1));

  const settings = await db.aiSettings.findUnique({ where: { courseId }, select: { extraPrompt: true } });
  const request = {
    system: buildSystem(settings?.extraPrompt ?? ""),
    messages: buildMessages(history, { problemMd: problem?.bodyMd ?? null, work: input.work, question: input.message }),
    maxTokens: AI_MAX_OUTPUT_TOKENS,
  };
  const client = deps.getClient();
  const estimatedCostUsd = estimateRequestCostUsd(request);
  const reservation = await deps.reserve({ studentId, courseId, now, estimatedCostUsd });

  const execute = async (send: (event: AskEvent) => void): Promise<void> => {
    let text = "";
    let usage: AiUsage = EMPTY_USAGE;
    let complete = false;
    let sawUsage = false;
    let failure: unknown = null;
    try {
      for await (const event of client.stream(request)) {
        if (event.type === "text") {
          text += event.text;
          send({ type: "text", text: event.text });
        } else if (event.type === "usage") {
          usage = event.usage;
          sawUsage = true;
        }
        else complete = true;
      }
    } catch (error) {
      failure = error;
    }
    if (failure === null && !complete) failure = new Error("스트림이 끝나기 전에 닫혔습니다.");
    if (failure === null && text === "") failure = new Error("빈 응답입니다.");
    if (failure !== null) console.error("AI 호출 실패:", failure instanceof Error ? failure.message : failure);

    // 얼마나 청구됐는지 모르면 보수적으로 예산에 넣는다: 끝까지 못 받았으면 출력 토큰을 상한(max_tokens)으로, 사용량을 아예 못 받았으면 예약 추정값으로.
    const rejected = failure instanceof AiNotBilledError;
    const billed: AiUsage = complete || rejected ? usage : { ...usage, outputTokens: AI_MAX_OUTPUT_TOKENS };
    const cost = rejected ? 0 : sawUsage ? costUsd(billed) : estimatedCostUsd;
    const recording = { studentId, courseId, threadId, isNew, problemId, question: input.message, answer: text, usage: billed, cost, startedAt: at, at: new Date(Math.max(deps.now().getTime(), at.getTime() + 1)) };
    try {
      if (!rejected) await record(recording);
    } catch (error) {
      console.error("AI 기록 실패:", error instanceof Error ? error.message : error);
      // 메시지 기록이 실패해도 청구된 비용은 예산에서 빠지면 안 된다: 사용량만 따로 더한다.
      // 커밋한 직후 연결이 끊긴 것이면 두 번 더해진다(많이 세는 쪽이라 둔다, ADR 0024 3절).
      await db.$transaction((tx) => settleUsage(tx, recording.at, cost)).catch((e) => console.error("AI 사용량 기록 실패:", e instanceof Error ? e.message : e));
      reservation.release();
      send({ type: "error", code: "record_failed", message: "답을 저장하지 못했습니다. 다시 질문해 주세요." });
      return;
    }
    // 화면은 done·error를 받자마자 남은 횟수를 다시 읽는다: 그 전에 풀어야 같은 질문을 두 번 세지 않는다.
    reservation.release();
    if (failure !== null) {
      send({
        type: "error",
        code: "ai_failed",
        message: rejected ? "답을 받지 못했습니다. 잠시 뒤 다시 질문해 주세요." : text === "" ? "답을 받지 못했습니다. 이 질문은 하루 질문 횟수에 들어갑니다. 잠시 뒤 다시 질문해 주세요." : "답이 중간에 끊겼습니다.",
        ...(rejected ? {} : { threadId }),
      });
    } else send({ type: "done", threadId });
  };

  // 예약은 성공·실패·중단 어느 쪽이든 기록이 끝나면(또는 기록이 실패해도) 푼다(위에서 못 풀고 나온 경우까지). 비용은 기록이 실제 값으로 이미 더했다.
  const run = async (send: (event: AskEvent) => void): Promise<void> => {
    try {
      await execute(send);
    } finally {
      reservation.release();
    }
  };

  return { run };
}

type Recording = {
  studentId: string;
  courseId: string;
  threadId: string;
  isNew: boolean;
  problemId: string | null;
  question: string;
  answer: string;
  usage: AiUsage;
  cost: number;
  startedAt: Date;
  at: Date;
};

async function record(r: Recording): Promise<void> {
  await db.$transaction(async (tx) => {
    if (r.isNew) await tx.aiThread.create({ data: { id: r.threadId, courseId: r.courseId, studentId: r.studentId, problemId: r.problemId, createdAt: r.startedAt } });
    const base = { threadId: r.threadId, courseId: r.courseId, studentId: r.studentId };
    await tx.aiMessage.create({ data: { ...base, role: "user", content: r.question, createdAt: r.startedAt } });
    if (r.answer !== "") {
      await tx.aiMessage.create({
        data: { ...base, role: "assistant", content: r.answer, inputTokens: totalInputTokens(r.usage), outputTokens: r.usage.outputTokens, costUsd: r.cost.toFixed(6), createdAt: r.at },
      });
    }
    await settleUsage(tx, r.at, r.cost);
  });
}

export type MyThread = { id: string; problemId: string | null; createdAt: string; messages: { id: string; role: "user" | "assistant"; content: string; createdAt: string }[] };

/** 내 스레드(최근 것부터)와 메시지. 학생·강좌 조건이 항상 걸린다(절대 규칙 2). problemId를 주면 그 문항의 것만. 비용·토큰은 내보내지 않는다. */
export async function listMyThreads(student: { studentId: string; courseId: string }, problemId: string | null, limit = 20): Promise<MyThread[]> {
  const rows = await db.aiThread.findMany({
    where: { studentId: student.studentId, courseId: student.courseId, ...(problemId ? { problemId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: {
      id: true,
      problemId: true,
      createdAt: true,
      messages: { where: { studentId: student.studentId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, role: true, content: true, createdAt: true } },
    },
  });
  return rows.map((t) => ({
    id: t.id,
    problemId: t.problemId,
    createdAt: t.createdAt.toISOString(),
    messages: t.messages.map((m) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.createdAt.toISOString() })),
  }));
}

/** 내 AI 대화 전부(내려받기, ADR 0028 7절): 강좌를 옮기기 전 것도 내 것이다. 비용·토큰은 읽지 않는다. 대화·시각 순. */
export const listAllMyMessages = (studentId: string) =>
  db.aiMessage.findMany({
    where: { studentId },
    orderBy: [{ thread: { createdAt: "asc" } }, { threadId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { threadId: true, role: true, content: true, createdAt: true, course: { select: { subject: true, grade: true, classNo: true } } },
  });
