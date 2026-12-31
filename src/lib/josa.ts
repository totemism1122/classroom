// 낱말 뒤의 조사를 받침에 맞게 하나만 붙인다(이슈 331). 한글로 끝나는 낱말에만 쓴다:
// 숫자·영문처럼 받침을 알 수 없는 값은 조사가 필요 없는 문장으로 쓴다.
export function withJosa(word: string, pair: "은/는" | "이/가" | "을/를"): string {
  const [closed, open] = pair.split("/");
  const hasBatchim = (word.charCodeAt(word.length - 1) - 0xac00) % 28 !== 0;
  return word + (hasBatchim ? closed : open);
}
