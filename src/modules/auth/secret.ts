import { createHmac } from "node:crypto";

export const MIN_SECRET_BYTES = 32;

/**
 * HMAC-SHA256(SESSION_SECRET, purpose + "\0" + message). 비밀이 없거나 32바이트 미만이면 throw한다.
 * 용도(purpose)를 입력에 섞어, 같은 문자열을 넣어도 용도가 다르면 값이 달라지게 한다
 * (rate limit 키 "rate-limit"과 신뢰 기기 태그 "trusted-did"가 서로의 값을 흉내 낼 수 없다).
 */
export function hmacSha256(purpose: string, message: string, encoding: "hex" | "base64url"): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET 환경변수가 설정되어 있지 않습니다.");
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length < MIN_SECRET_BYTES) throw new Error(`SESSION_SECRET은 ${MIN_SECRET_BYTES}바이트 이상이어야 합니다.`);
  return createHmac("sha256", bytes).update(`${purpose}\0${message}`).digest(encoding);
}
