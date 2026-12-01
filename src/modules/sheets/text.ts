// 문자열 안전 검사. NUL(\u0000)은 PostgreSQL jsonb가 거부하고, 외톨이 서로게이트는 UTF-8로 바뀌지 못해 저장·내보내기에서 깨진다.
// 스키마·셀 값의 모든 문자열이 같은 검사를 쓴다.

const UNSAFE = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export const hasUnsafeChar = (s: string): boolean => UNSAFE.test(s);

export const UNSAFE_CHAR_MESSAGE = "쓸 수 없는 문자가 들어 있습니다.";
