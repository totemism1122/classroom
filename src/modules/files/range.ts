// Range 요청 헤더 해석(RFC 7233). PDF.js가 큰 PDF를 조각으로 받고 영상·자료를 이어 받을 때 쓴다.
// 범위 하나(`bytes=a-b`·`a-`·`-n`)만 받는다. 여러 범위·모르는 단위·문법 오류는 헤더가 없는 것으로 보고 전체(200)를 준다(규격이 허용).
// 문법은 맞지만 파일 밖이면 416이다.

export type RangeResult =
  | { kind: "full" }
  /** 양끝 포함 */
  | { kind: "partial"; start: number; end: number }
  | { kind: "unsatisfiable" };

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/;

export function parseRange(header: string | null | undefined, size: number): RangeResult {
  const match = header ? SINGLE_RANGE.exec(header.trim()) : null;
  if (!match) return { kind: "full" };
  const [, first, last] = match;
  if (first === "" && last === "") return { kind: "full" };

  if (first === "") {
    // 끝에서 n바이트
    const count = Number(last);
    if (!Number.isSafeInteger(count)) return { kind: "full" };
    if (count === 0 || size === 0) return { kind: "unsatisfiable" }; // 크기 0인 파일에는 줄 범위가 없다
    return { kind: "partial", start: Math.max(size - count, 0), end: size - 1 };
  }

  const start = Number(first);
  const end = last === "" ? Infinity : Number(last);
  if (!Number.isSafeInteger(start) || (last !== "" && !Number.isSafeInteger(end)) || end < start) return { kind: "full" };
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end: Math.min(end, size - 1) };
}
