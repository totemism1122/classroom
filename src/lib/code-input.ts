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

/**
 * 자동 제출 판정(기획서 4.1). 입력이 바뀔 때마다 부른다.
 * - 8자 미만이면 다시 "무장"한다(다음에 8자가 되면 제출할 수 있다).
 * - 형식이 맞는 8자가 되었고 무장돼 있으면 제출하고 무장을 푼다. 실패해도 입력을 고치기(8자 미만으로 줄이기) 전에는 같은 값으로 다시 자동 제출하지 않는다:
 *   실패 횟수가 서버 한도(ADR 0012)에 세어지므로 반복 루프를 만들지 않는다. 제출 버튼은 언제든 직접 쓸 수 있다.
 * - 형식이 틀린 8자는 보내지 않는다(화면 안내는 codeEntryProblem).
 */
export function nextAutoSubmit(code: string, armed: boolean): { submit: boolean; armed: boolean } {
  if (code.length < CODE_LENGTH) return { submit: false, armed: true };
  if (armed && isWellFormedCode(code)) return { submit: true, armed: false };
  return { submit: false, armed };
}
