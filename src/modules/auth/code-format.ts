// 개별코드의 형식 규칙. 서버 전용 의존(crypto, argon2)이 없어 로그인 화면(클라이언트)도 같은 규칙을 쓴다.
// 해시·생성은 code.ts가 맡는다.

// 대문자+숫자에서 0·O·1·I·L을 뺀 31자 (ARCHITECTURE 4절)
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 8;

// 대문자화와 공백·하이픈 제거만 한다. 알파벳 밖 문자(0·O·1·I·L 등)는 바꾸지 않는다.
// 그런 입력을 어떻게 응대할지는 로그인 쪽 판단이며, 형식 판정은 isWellFormedCode가 맡는다.
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]+/g, "");
}

const WELL_FORMED = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

export function isWellFormedCode(code: string): boolean {
  return WELL_FORMED.test(code);
}
