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

export function createAnthropicClient(sdk: Anthropic): AiClient {
  return {
    async *stream({ system, messages, maxTokens }) {
      const events = await sdk.messages.create({
        model: AI_MODEL,
        max_tokens: maxTokens,
        system,
        messages,
        // 짧은 힌트에 추론은 필요 없고 추론 토큰은 출력 단가로 청구된다.
        thinking: { type: "disabled" },
        stream: true,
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

/** 요청 하나의 제한 시간과 재시도 횟수(재시도마다 비용이 청구될 수 있어 적게 둔다). */
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 1;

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
  cached ??= createAnthropicClient(new Anthropic({ apiKey, timeout: REQUEST_TIMEOUT_MS, maxRetries: MAX_RETRIES }));
  return cached;
}
