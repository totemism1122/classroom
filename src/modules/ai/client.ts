import { setTimeout as sleep } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "@/lib/errors";
import { AI_MODEL } from "./constants";
import type { AiUsage } from "./pricing";
import type { AiChatMessage, AiSystemBlock } from "./prompt";

// Anthropic 호출을 감싼 서버 전용 인터페이스(절대 규칙 6). 키는 서버 환경변수 ANTHROPIC_API_KEY에서만 읽는다.
// 이 파일은 src/modules/ai/service.ts와 API 라우트만 가져온다(클라이언트 번들 금지: tests/unit/ai-server-only-static.test.ts).
// 시험은 AiClient를 구현한 가짜를 service에 주입한다. 앱에는 시험 모드가 없다(E2E는 ANTHROPIC_BASE_URL을 가짜 서버로 돌린다).

export type AiRequest = { system: AiSystemBlock[]; messages: AiChatMessage[]; maxTokens: number };

export type AiStreamEvent =
  | { type: "text"; text: string }
  /** 지금까지 보고된 사용량(누적). 여러 번 올 수 있고 마지막 것이 가장 최신이다. */
  | { type: "usage"; usage: AiUsage }
  /** 모델이 끝까지 응답했다(message_stop). 이것 없이 스트림이 끝나면 중단된 것이다. */
  | { type: "end" };

export interface AiClient {
  stream(request: AiRequest): AsyncIterable<AiStreamEvent>;
}

/**
 * 청구될 수 없게 실패했다: 연결 자체가 안 됐거나 API가 오류 상태로 거절했다(ADR 0024 3절).
 * stream이 던지는 그 밖의 오류는 모두 "요청이 도착했을 수 있다"로 본다(하루 횟수·예산에 넣는다).
 */
export class AiNotBilledError extends Error {}

/** 요청을 보내기 전(이름 찾기·TCP 연결·인증서 확인)에만 나는 오류 코드. ECONNRESET·일반 TLS 오류처럼 보낸 뒤에도 날 수 있는 것은 넣지 않는다. */
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function causes(error: unknown): Error[] {
  return error instanceof Error ? [error, ...causes(error.cause)] : [];
}

/**
 * SDK에 넘기는 fetch. 보내기 전의 연결 실패를 AiNotBilledError로 바꿔 던진다. SDK는 연결 시간 초과를 cause 없는
 * APIConnectionTimeoutError로 바꿔 버리므로 여기서 가려야 한다. 오류 문구·cause에 "timeout"이 있으면 SDK가 다시 시간 초과로 보므로 싣지 않는다.
 */
export function connectGuardedFetch(send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    try {
      return await send(input, init);
    } catch (error) {
      if (causes(error).some((cause) => NOT_SENT_CODES.has((cause as NodeJS.ErrnoException).code ?? ""))) throw new AiNotBilledError("API에 연결하지 못했습니다.");
      throw error;
    }
  };
}

function isNotBilled(error: unknown): boolean {
  if (error instanceof Anthropic.APIError && typeof error.status === "number") return true;
  return causes(error).some((cause) => cause instanceof AiNotBilledError);
}

/** 다시 시도 전 대기(ADR 0024 3절): retry-after(없으면 1초)가 상한 이하일 때만, 거기에 0~RETRY_JITTER_MS 무작위를 더한다. */
const RETRY_AFTER_CAP_MS = 5_000;
const DEFAULT_RETRY_AFTER_MS = 1_000;
export const RETRY_JITTER_MS = 3_000;

/** 한 번 다시 보내도 되는 거절(응답 헤더의 429·529, 월 한도 429 제외)이면 기다릴 시간, 아니면 null. */
function retryDelayMs(error: unknown, jitterMs: number): number | null {
  if (!(error instanceof Anthropic.APIError) || (error.status !== 429 && error.status !== 529)) return null;
  if (error.errorCode === "enforced_spend_limit_reached" || error.headers?.get("x-should-retry") === "false") return null;
  const seconds = Number(error.headers?.get("retry-after") ?? NaN);
  const after = seconds >= 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS;
  return after > RETRY_AFTER_CAP_MS ? null : after + Math.random() * jitterMs;
}

const unavailable = () => new HttpError(503, "AI 질문을 지금 쓸 수 없습니다.", "ai_unavailable");

type RawUsage = { input_tokens?: number | null; output_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null };

/** 이벤트의 usage를 이전 값 위에 덮어쓴다(null·없는 필드는 이전 값 유지). message_delta는 누적값을 준다. */
function mergeUsage(previous: AiUsage, raw: RawUsage): AiUsage {
  return {
    inputTokens: raw.input_tokens ?? previous.inputTokens,
    outputTokens: raw.output_tokens ?? previous.outputTokens,
    cacheWriteTokens: raw.cache_creation_input_tokens ?? previous.cacheWriteTokens,
    cacheReadTokens: raw.cache_read_input_tokens ?? previous.cacheReadTokens,
  };
}

/**
 * 요청 하나의 전체 마감(헤더부터 마지막 조각까지). SDK의 timeout은 응답 헤더까지만 재므로 본문이 멈추면(undici bodyTimeout 300초) 오래 매달린다.
 * 마감에 닿으면 스트림이 중단 오류를 던지고, service.ts가 중단 규칙대로(출력 상한 청구) 기록한다.
 */
export const REQUEST_DEADLINE_MS = 60_000;

export function createAnthropicClient(sdk: Anthropic, deadlineMs: number = REQUEST_DEADLINE_MS, jitterMs: number = RETRY_JITTER_MS): AiClient {
  return {
    async *stream({ system, messages, maxTokens }) {
      // 마감 하나가 두 번의 시도와 그 사이 대기, 본문까지 덮는다.
      const signal = AbortSignal.timeout(deadlineMs);
      const send = () =>
        sdk.messages.create(
          {
            model: AI_MODEL,
            max_tokens: maxTokens,
            system,
            messages,
            // 짧은 힌트에 추론은 필요 없고 추론 토큰은 출력 단가로 청구된다.
            thinking: { type: "disabled" },
            stream: true,
          },
          { signal },
        );
      // 거절 판정과 다시 시도는 응답 헤더까지만 한다. 200 뒤의 오류(SSE error 이벤트 포함)는 이미 처리를 시작한 요청이다.
      const events = await send()
        .catch(async (error: unknown) => {
          const delay = retryDelayMs(error, jitterMs);
          if (delay === null) throw error;
          // 기다리는 중 마감이 오면 처음 거절을 그대로 알린다.
          await sleep(delay, undefined, { signal }).catch(() => {
            throw error;
          });
          return send();
        })
        .catch((error: unknown) => {
          throw isNotBilled(error) ? new AiNotBilledError(error instanceof Error ? error.message : String(error), { cause: error }) : error;
        });
      let usage: AiUsage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };
      for await (const event of events) {
        if (event.type === "message_start") {
          usage = mergeUsage(usage, event.message.usage);
          yield { type: "usage", usage };
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        } else if (event.type === "message_delta") {
          usage = mergeUsage(usage, event.usage);
          yield { type: "usage", usage };
        } else if (event.type === "message_stop") {
          yield { type: "end" };
        }
      }
    },
  };
}

/** 헤더까지의 제한 시간(전체 마감은 REQUEST_DEADLINE_MS)과 재시도 횟수. SDK가 다시 보내면 청구될 수 있는 요청을 다 셀 수 없어 0이다(429·529 한 번은 위에서 앱이 직접 한다). */
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 0;

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * 운영(NODE_ENV=production)에서 ANTHROPIC_BASE_URL이 loopback이 아닌 곳을 가리키면 무시하고 공식 주소를 쓴다(키가 엉뚱한 서버로 가는 것을 막는다).
 * loopback은 E2E 하네스의 가짜 서버(tests/e2e/support/fake-anthropic.ts)가 쓴다. 운영 Anthropic은 외부 호스트라 영향이 없다. 경고에 값은 싣지 않는다.
 * 운영이 아니면 SDK가 환경변수를 그대로 읽는다(undefined).
 */
export function resolveBaseUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const configured = env.ANTHROPIC_BASE_URL;
  if (!configured || env.NODE_ENV !== "production") return undefined;
  let host: string | null = null;
  try {
    host = new URL(configured).hostname;
  } catch {
    host = null;
  }
  if (host !== null && LOOPBACK_HOSTS.has(host)) return undefined;
  console.warn("운영에서 ANTHROPIC_BASE_URL이 loopback이 아니라 무시합니다.");
  return DEFAULT_BASE_URL;
}

let cached: AiClient | undefined;

/**
 * 운영 클라이언트. 모델은 코드 상수로 고정이라 AI_MODEL 환경변수가 다른 값이면 거부한다(절대 규칙 6). 키가 없으면 503.
 * ANTHROPIC_BASE_URL 등은 SDK가 환경에서 읽는다.
 */
export function getAiClient(): AiClient {
  const configuredModel = process.env.AI_MODEL;
  if (configuredModel !== undefined && configuredModel !== "" && configuredModel !== AI_MODEL) {
    console.error(`AI_MODEL=${configuredModel}은(는) 허용되지 않습니다. ${AI_MODEL} 고정입니다.`);
    throw unavailable();
  }
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw unavailable();
  cached ??= createAnthropicClient(new Anthropic({ apiKey, baseURL: resolveBaseUrl(), timeout: REQUEST_TIMEOUT_MS, maxRetries: MAX_RETRIES, fetch: connectGuardedFetch() }));
  return cached;
}
