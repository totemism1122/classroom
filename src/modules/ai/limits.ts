// 호출 전 한도 검사 자리(ADR 0024 3절: 학생 일일 한도 429 → 일일 전체 상한 429). 이슈 150이 이 함수를 채운다.
// 지금은 모두 통과시킨다. 시험(tests/db/ai-ask.test.ts)은 이 모듈을 거부하는 구현으로 대체해 호출 위치와 순서(isOpen 뒤, API 호출 앞)를 확인한다.

export type AiLimitContext = { studentId: string; courseId: string; now: Date };
export type AiLimitCheck = (context: AiLimitContext) => Promise<void>;

/** 한도를 넘으면 HttpError(429)를 던진다. */
export const checkAiLimits: AiLimitCheck = async () => {};
