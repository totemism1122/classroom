import { CODE_LENGTH, isWellFormedCode, normalizeCode } from "@/modules/auth/code-format";

/** 입력창에 보여 줄 값: 대문자, 공백·하이픈 무시, 코드 길이까지. 붙여넣기도 이 함수를 거친다. */
export function formatCodeInput(raw: string): string {
  return normalizeCode(raw).slice(0, CODE_LENGTH);
}

/**
 * 서버에 보내기 전에 걸러 낼 문제. 형식이 틀린 코드는 서버가 실패 횟수에 세므로(ADR 0012) 화면에서 먼저 알려 준다.
 * 문제가 없으면 null.
 */
export function codeEntryProblem(code: string): string | null {
  if (code.length < CODE_LENGTH) return `코드 ${CODE_LENGTH}자를 입력해 주세요.`;
  if (!isWellFormedCode(code)) return "코드에는 0, O, 1, I, L 글자가 쓰이지 않습니다. 다시 확인해 주세요.";
  return null;
}

export const TOTP_LENGTH = 6;

/** 교사 인증 코드 입력창: 숫자만, 6자리까지. 인증 앱의 "123 456" 형태를 붙여넣어도 된다. */
export function formatTotpInput(raw: string): string {
  return raw.replace(/\D+/g, "").slice(0, TOTP_LENGTH);
}
