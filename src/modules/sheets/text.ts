// 문자열 안전 검사. NUL(\u0000)은 PostgreSQL jsonb가 거부하고, 외톨이 서로게이트는 UTF-8로 바뀌지 못해 저장·내보내기에서 깨진다.
// 스키마·셀 값의 모든 문자열이 같은 검사를 쓴다.
// 정규식의 lookbehind는 Safari 16.4 미만에서 SyntaxError라 브라우저(편집기·학생 그리드)가 이 파일을 가져올 수 있도록 코드 유닛을 직접 훑는다.

export function hasUnsafeChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0) return true;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1); // 끝을 넘으면 NaN이라 아래 비교가 거짓이다
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true; // 짝 없는 앞 서로게이트
    } else if (c >= 0xdc00 && c <= 0xdfff) return true; // 짝 없는 뒤 서로게이트
  }
  return false;
}

export const UNSAFE_CHAR_MESSAGE = "쓸 수 없는 문자가 들어 있습니다.";
