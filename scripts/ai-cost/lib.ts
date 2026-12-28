// AI 1회 단가 측정의 순수 로직(이슈 153, ADR 0004). 네트워크·환경변수 읽기는 measure.ts가 맡고, 여기는 시험할 수 있는 계산만 둔다.
// 요청 본문은 운영 경로(src/modules/ai/client.ts의 createAnthropicClient)가 만든 것을 그대로 가로채 쓴다: 모델·max_tokens·thinking·system(cache_control) 모두 운영과 같다.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type Anthropic from "@anthropic-ai/sdk";
import { AI_DEFAULT_MONTHLY_BUDGET_USD, AI_DEFAULT_STUDENT_DAILY_LIMIT, AI_MAX_OUTPUT_TOKENS, AI_MODEL, AI_PRICES } from "@/modules/ai/constants";
import { createAnthropicClient } from "@/modules/ai/client";
import { costUsd, estimateMaxCostUsd, type AiUsage } from "@/modules/ai/pricing";
import { buildMessages, buildSystem, type AiChatMessage } from "@/modules/ai/prompt";

/** ADR 0004의 가정: 학생당 하루 30회·월 예산 $90(constants.ts의 기본값을 쓴다), 1회 약 $0.0006. */
export const STUDENT_DAILY_LIMIT = AI_DEFAULT_STUDENT_DAILY_LIMIT;
export const MONTHLY_BUDGET_USD = AI_DEFAULT_MONTHLY_BUDGET_USD;
export const ADR_ASSUMED_COST_USD = 0.0006;
/** --count에서 출력 토큰 가정치: 한국어 3~5문장 답은 대략 150~300토큰. */
export const DEFAULT_ASSUMED_OUTPUT_TOKENS = 250;
export const EXPECTED_PROMPT_COUNT = 30;

export type PromptCase = {
  id: string;
  kind: "short" | "math" | "review" | "long" | "followup";
  /** 문항 출처(저장소 안 파일과 위치) */
  source: string;
  problemMd: string | null;
  work: string | null;
  question: string;
  /** 이전 턴(오래된 것부터). 비어 있으면 새 질답 */
  history: AiChatMessage[];
};
export type PromptFile = { note: string; teacherPrompt: string; prompts: PromptCase[] };

export function loadPrompts(path: string): PromptFile {
  return JSON.parse(readFileSync(path, "utf8")) as PromptFile;
}

// ---- 요청 본문 ----

export type RequestBody = Anthropic.MessageCreateParamsStreaming;

/** 운영 service.ts와 같은 방식으로 요청(system·messages·maxTokens)을 만든다. */
export function buildAiRequest(prompt: PromptCase, teacherPrompt: string) {
  return {
    system: buildSystem(teacherPrompt),
    messages: buildMessages(prompt.history, { problemMd: prompt.problemMd, work: prompt.work, question: prompt.question }),
    maxTokens: AI_MAX_OUTPUT_TOKENS,
  };
}

/** 운영 클라이언트가 SDK에 넘기는 create() 인자를 가로챈다(호출은 하지 않는다). */
export async function captureRequestBody(prompt: PromptCase, teacherPrompt: string): Promise<RequestBody> {
  let captured: RequestBody | undefined;
  const sdk = {
    messages: {
      create: async (body: RequestBody) => {
        captured = body;
        return (async function* () {})();
      },
    },
  } as unknown as Anthropic;
  for await (const event of createAnthropicClient(sdk).stream(buildAiRequest(prompt, teacherPrompt))) void event;
  if (!captured) throw new Error("요청 본문을 만들지 못했습니다.");
  return captured;
}

/** countTokens에 넘기는 인자: 입력에 영향을 주는 모델·system·messages만 쓴다(max_tokens·stream은 입력 토큰과 무관). */
export const countParams = (body: RequestBody) => ({ model: body.model, system: body.system as Anthropic.TextBlockParam[], messages: body.messages });

/** 대략의 입력 글자 수(system 텍스트 + messages 본문). 토큰 수가 아니라 규모를 보는 용도다. */
export function approxInputChars(body: RequestBody): number {
  const system = (body.system as Anthropic.TextBlockParam[] | undefined) ?? [];
  return system.reduce((sum, block) => sum + block.text.length, 0) + body.messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 0), 0);
}

/** 이 호출의 최악 비용(한도 예약과 같은 식, service.ts) */
export const worstCaseCostUsd = (body: RequestBody) => estimateMaxCostUsd(JSON.stringify(body.system).length + JSON.stringify(body.messages).length);

// ---- 결과·계산 ----

export type CallResult = {
  id: string;
  kind: PromptCase["kind"];
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  /** --run에서만: 답 글자 수 */
  answerChars?: number;
};
export type MeasurementFile = {
  mode: "count" | "run";
  createdAt: string;
  model: string;
  prices: typeof AI_PRICES;
  /** count 모드의 출력 토큰 가정치 */
  assumedOutputTokens?: number;
  calls: CallResult[];
};

export function callFromUsage(prompt: Pick<PromptCase, "id" | "kind">, usage: AiUsage, extra: { answerChars?: number } = {}): CallResult {
  return { id: prompt.id, kind: prompt.kind, ...usage, costUsd: costUsd(usage), ...extra };
}

/** --count: 캐시 없이 센 입력 토큰 + 출력 가정치로 예상 비용을 만든다(캐시 절감은 반영하지 않는 보수적 값). */
export function callFromCount(prompt: Pick<PromptCase, "id" | "kind">, inputTokens: number, assumedOutputTokens: number): CallResult {
  return callFromUsage(prompt, { inputTokens, outputTokens: assumedOutputTokens, cacheWriteTokens: 0, cacheReadTokens: 0 });
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** 가까운 순위(nearest-rank) 백분위 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export type Summary = {
  calls: number;
  meanCostUsd: number;
  medianCostUsd: number;
  p90CostUsd: number;
  maxCostUsd: number;
  meanInputTokens: number;
  meanCacheWriteTokens: number;
  meanCacheReadTokens: number;
  meanOutputTokens: number;
  /** 학생 1명이 하루 30회를 모두 가장 비싼 호출로 쓴 경우 */
  studentDailyMaxUsd: number;
  /** 평균 단가로 30회 쓴 경우 */
  studentDailyMeanUsd: number;
  /** 월 예산 $90으로 감당하는 호출 수(평균 단가·p90 단가 기준) */
  monthlyCallsAtMean: number;
  monthlyCallsAtP90: number;
  /** 월 예산이 감당하는 "하루 30회를 모두 쓴 학생"의 학생·일 수(평균 단가) */
  studentDaysAtMean: number;
  /** 측정 평균 ÷ ADR 가정 */
  ratioToAdr: number;
};

export function summarize(calls: CallResult[]): Summary {
  const costs = calls.map((c) => c.costUsd);
  const n = calls.length;
  const mean = n === 0 ? 0 : sum(costs) / n;
  const p90 = percentile(costs, 0.9);
  const avg = (pick: (c: CallResult) => number) => (n === 0 ? 0 : sum(calls.map(pick)) / n);
  return {
    calls: n,
    meanCostUsd: mean,
    medianCostUsd: percentile(costs, 0.5),
    p90CostUsd: p90,
    maxCostUsd: Math.max(0, ...costs),
    meanInputTokens: avg((c) => c.inputTokens),
    meanCacheWriteTokens: avg((c) => c.cacheWriteTokens),
    meanCacheReadTokens: avg((c) => c.cacheReadTokens),
    meanOutputTokens: avg((c) => c.outputTokens),
    studentDailyMaxUsd: Math.max(0, ...costs) * STUDENT_DAILY_LIMIT,
    studentDailyMeanUsd: mean * STUDENT_DAILY_LIMIT,
    monthlyCallsAtMean: mean > 0 ? Math.floor(MONTHLY_BUDGET_USD / mean) : 0,
    monthlyCallsAtP90: p90 > 0 ? Math.floor(MONTHLY_BUDGET_USD / p90) : 0,
    studentDaysAtMean: mean > 0 ? MONTHLY_BUDGET_USD / (mean * STUDENT_DAILY_LIMIT) : 0,
    ratioToAdr: mean / ADR_ASSUMED_COST_USD,
  };
}

/** 실제 호출 한 건이 측정에 쓸 수 없는 응답인지(운영 service.ts의 sawUsage와 같은 기준). 문제가 있으면 이유를 돌려준다. */
export function invalidRun(usage: AiUsage, sawUsage: boolean, answerChars: number): string | null {
  if (!sawUsage) return "usage 이벤트가 없습니다.";
  if (usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens + usage.cacheReadTokens === 0) return "usage 토큰이 모두 0입니다.";
  if (answerChars === 0) return "답 글자가 없습니다.";
  return null;
}

// ---- 명령줄 ----

export type Mode = "offline" | "count" | "run" | "report";
export type CliOptions = { mode: Mode; assumedOutputTokens: number; resultFile: string | null };

/** 모드는 정확히 하나. --run은 --yes-i-approve-cost 없이는 거부한다(비용이 드는 호출은 사용자 승인 뒤에만). */
export function parseCli(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      offline: { type: "boolean" },
      count: { type: "boolean" },
      run: { type: "boolean" },
      report: { type: "boolean" },
      "yes-i-approve-cost": { type: "boolean" },
      "assume-output": { type: "string" },
      file: { type: "string" },
    },
  });
  const modes = (["offline", "count", "run", "report"] as const).filter((m) => values[m]);
  if (modes.length !== 1) throw new Error("--offline, --count, --run, --report 중 하나만 지정하세요.");
  const mode = modes[0];
  if (values["yes-i-approve-cost"] && mode !== "run") throw new Error("--yes-i-approve-cost는 --run과 함께만 씁니다.");
  if (mode === "run" && !values["yes-i-approve-cost"]) throw new Error("--run은 실제 API를 30번 호출해 비용이 듭니다. 승인을 받은 뒤 --yes-i-approve-cost를 함께 주세요.");
  const assumed = values["assume-output"] === undefined ? DEFAULT_ASSUMED_OUTPUT_TOKENS : Number(values["assume-output"]);
  if (!Number.isInteger(assumed) || assumed <= 0 || assumed > AI_MAX_OUTPUT_TOKENS) throw new Error(`--assume-output은 1~${AI_MAX_OUTPUT_TOKENS} 사이의 정수여야 합니다.`);
  return { mode, assumedOutputTokens: assumed, resultFile: values.file ?? null };
}

/** 가짜 서버로 측정되는 것을 막는다. 값은 출력하지 않는다. */
export function assertRealEndpoint(env: Record<string, string | undefined>): void {
  if (env.ANTHROPIC_BASE_URL) throw new Error("ANTHROPIC_BASE_URL이 설정돼 있어 중단합니다(가짜 서버로 측정되는 것을 막습니다). 환경변수를 지우고 다시 실행하세요.");
}

// ---- 문서 ----

const usd = (value: number, digits = 6) => `$${value.toFixed(digits)}`;
const num = (value: number) => value.toFixed(1);

/** docs/ai-cost-measurement.md 내용. 결과가 없으면 "측정 전" 뼈대. */
export function renderReport(measurement: MeasurementFile | null): string {
  const head = `# AI 1회 단가 측정 (이슈 153, ADR 0004)

4단계 관문: 실제 프롬프트 30개로 1회 단가를 재측정한다. 이 문서는 \`pnpm tsx scripts/ai-cost/measure.ts --report\`가 만든다(손으로 고치지 않는다).

## 기준
- 모델 ${AI_MODEL}, 단가(USD/MTok): 입력 ${AI_PRICES.inputPerMTok}, 출력 ${AI_PRICES.outputPerMTok}, 캐시 쓰기 ${AI_PRICES.cacheWritePerMTok}, 캐시 읽기 ${AI_PRICES.cacheReadPerMTok} (src/modules/ai/constants.ts)
- ADR 0004 가정: 1회 약 ${usd(ADR_ASSUMED_COST_USD, 4)}, 학생당 하루 ${STUDENT_DAILY_LIMIT}회, 월 예산 $${MONTHLY_BUDGET_USD}
- 프롬프트: scripts/ai-cost/prompts.json (seed-content.ts의 수학 시드 문항 17개로 만든 30개: 짧은 질문 8, 수식 6, 풀이 검토 7, 긴 질문 4, 이어지는 대화 5)
- 요청 본문은 운영 경로(buildSystem·buildMessages·createAnthropicClient)가 만든 것과 같다.
- 운영 기본(teacherPrompt 빈 값)에서는 system 접두부가 캐시 최소 길이보다 짧아 캐시가 걸리지 않을 수 있다. 그러면 캐시 쓰기·읽기 토큰은 0이고 입력은 모두 일반 단가로 계산된다. 교사 지침을 길게 쓴 강좌는 달라질 수 있으나 이번 측정에는 넣지 않았다.
`;
  if (!measurement) {
    return `${head}
## 결과
측정 전. 사용자 승인을 받은 뒤 \`--count\`(무료 토큰 카운팅)와 \`--run --yes-i-approve-cost\`(실제 30회 호출)를 실행하고 \`--report\`로 이 절을 채운다.

| 항목 | 값 |
| --- | --- |
| 1회 평균 단가 | 측정 전 |
| 1회 중앙값 | 측정 전 |
| 1회 p90 | 측정 전 |
| 호출당 평균 토큰(입력 / 캐시 쓰기 / 캐시 읽기 / 출력) | 측정 전 |
| 학생 1명 일일 ${STUDENT_DAILY_LIMIT}회 최대 비용(가장 비싼 호출 × ${STUDENT_DAILY_LIMIT}) | 측정 전 |
| 월 $${MONTHLY_BUDGET_USD}로 감당하는 호출 수(평균 / p90) | 측정 전 |
| ADR 0004 가정(${usd(ADR_ASSUMED_COST_USD, 4)})과의 차이 | 측정 전 |

## 판단
측정 전.
`;
  }
  const s = summarize(measurement.calls);
  const kind = measurement.mode === "run" ? "실측(실제 호출 usage)" : `예상치(입력은 countTokens, 출력은 가정 ${measurement.assumedOutputTokens}토큰, 캐시 절감 미반영)`;
  const estimateNote = measurement.mode === "run" ? "" : "\n> 예상치(출력 토큰 가정·캐시 미반영)입니다. 판정 아님.\n";
  return `${head}
## 결과 (${kind}, ${measurement.createdAt})

| 항목 | 값 |
| --- | --- |
| 호출 수 | ${s.calls} |
| 1회 평균 단가 | ${usd(s.meanCostUsd)} |
| 1회 중앙값 | ${usd(s.medianCostUsd)} |
| 1회 p90 | ${usd(s.p90CostUsd)} |
| 1회 최대 | ${usd(s.maxCostUsd)} |
| 호출당 평균 토큰 | 입력 ${num(s.meanInputTokens)} / 캐시 쓰기 ${num(s.meanCacheWriteTokens)} / 캐시 읽기 ${num(s.meanCacheReadTokens)} / 출력 ${num(s.meanOutputTokens)} |
| 학생 1명 일일 ${STUDENT_DAILY_LIMIT}회 최대 비용(최대 호출 × ${STUDENT_DAILY_LIMIT}) | ${usd(s.studentDailyMaxUsd, 4)} |
| 학생 1명 일일 ${STUDENT_DAILY_LIMIT}회 평균 비용 | ${usd(s.studentDailyMeanUsd, 4)} |
| 월 $${MONTHLY_BUDGET_USD}로 감당하는 호출 수 | 평균 단가 ${s.monthlyCallsAtMean.toLocaleString("en-US")}회 / p90 단가 ${s.monthlyCallsAtP90.toLocaleString("en-US")}회 |
| 월 예산이 감당하는 "하루 ${STUDENT_DAILY_LIMIT}회를 모두 쓴 학생"의 학생·일 수 | ${num(s.studentDaysAtMean)} (평균 단가) |
| ADR 0004 가정(${usd(ADR_ASSUMED_COST_USD, 4)}) 대비 | 평균 ${s.ratioToAdr.toFixed(2)}배 (차이 ${usd(s.meanCostUsd - ADR_ASSUMED_COST_USD)}) |

## 판단
사용자 판단 필요(이슈 #153). 이 문서는 ADR 0004 가정 대비 배수와 여유만 보여 주고, 한도(학생 ${STUDENT_DAILY_LIMIT}회·월 $${MONTHLY_BUDGET_USD}) 변경 여부는 정하지 않는다.
${estimateNote}`;
}
