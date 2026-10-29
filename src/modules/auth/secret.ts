import { createHmac } from "node:crypto";

export const MIN_SECRET_BYTES = 32;

/**
 * HMAC-SHA256(SESSION_SECRET, message). 비밀이 없거나 32바이트 미만이면 throw한다.
 * rate limit 키(hex)와 신뢰 기기 서명(base64url)이 함께 쓴다.
 */
export function hmacSha256(message: string, encoding: "hex" | "base64url"): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("SESSION_SECRET 환경변수가 설정되어 있지 않습니다.");
  const bytes = Buffer.from(secret, "utf8");
  if (bytes.length < MIN_SECRET_BYTES) throw new Error(`SESSION_SECRET은 ${MIN_SECRET_BYTES}바이트 이상이어야 합니다.`);
  return createHmac("sha256", bytes).update(message).digest(encoding);
}
