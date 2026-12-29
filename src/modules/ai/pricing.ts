import { AI_MAX_OUTPUT_TOKENS, AI_PRICES, type AiPrices } from "./constants";

// 호출 한 번의 비용 계산(순수 함수). 토큰 필드는 Anthropic usage의 이름을 따른다:
// input_tokens는 캐시 쓰기·읽기를 뺀 나머지 입력이고, 캐시 토큰은 별도 필드다.

export type AiUsage = {
  /** 캐시와 무관한 입력 토큰(usage.input_tokens) */
  inputTokens: number;
  outputTokens: number;
  /** usage.cache_creation_input_tokens */
  cacheWriteTokens: number;
  /** usage.cache_read_input_tokens */
  cacheReadTokens: number;
};

export const EMPTY_USAGE: AiUsage = { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 };

/** 토큰 수 × (USD/MTok) = 마이크로달러이므로 정수로 반올림한 뒤 100만으로 나눠 소수 6자리 USD로 만든다. */
export function costUsd(usage: AiUsage, prices: AiPrices = AI_PRICES): number {
  const micro =
    usage.inputTokens * prices.inputPerMTok +
    usage.outputTokens * prices.outputPerMTok +
    usage.cacheWriteTokens * prices.cacheWritePerMTok +
    usage.cacheReadTokens * prices.cacheReadPerMTok;
  return Math.round(micro) / 1_000_000;
}

/** ai_messages의 input_tokens: 캐시를 포함한 전체 입력 토큰 */
export const totalInputTokens = (usage: AiUsage) => usage.inputTokens + usage.cacheWriteTokens + usage.cacheReadTokens;

/** 입력 글자 한 개를 토큰 2개로 보는 보수적 추정(한국어는 글자당 1~2토큰). 예약용이라 실제보다 크게 잡는다. */
const TOKENS_PER_CHAR_UPPER = 2;

/**
 * 호출 한 건의 최악 비용(USD): 입력은 글자당 2토큰에 max(입력, 캐시 쓰기) 단가, 출력은 max_tokens 전부. 한도 예약(limits.ts)에 쓰고, 응답 뒤 실제 비용으로 정산한다.
 * 시스템 프롬프트에 캐시 표시를 붙이므로 처음 보내는 입력은 캐시 쓰기 단가(입력보다 비쌈)로 청구된다. 입력 단가만 쓰면 최악이 과소 추정된다.
 */
export function estimateMaxCostUsd(inputChars: number, prices: AiPrices = AI_PRICES): number {
  const worstInputPerMTok = Math.max(prices.inputPerMTok, prices.cacheWritePerMTok);
  const micro = Math.ceil(inputChars * TOKENS_PER_CHAR_UPPER) * worstInputPerMTok + AI_MAX_OUTPUT_TOKENS * prices.outputPerMTok;
  return Math.round(micro) / 1_000_000;
}

/** 보낼 본문(시스템 프롬프트·대화)의 최악 비용 */
export const estimateRequestCostUsd = (request: { system: unknown; messages: unknown }) => estimateMaxCostUsd(JSON.stringify(request.system).length + JSON.stringify(request.messages).length);
