import { createHash, timingSafeEqual } from "node:crypto";

/** SHA-256을 소문자 hex 64자로. 세션 토큰·remember validator처럼 DB에는 해시만 두는 값에 쓴다. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 상수 시간 문자열 비교. 바이트 길이가 다르면 비교하지 않고 false. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
