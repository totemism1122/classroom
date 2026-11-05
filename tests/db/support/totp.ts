import { generateSync } from "otplib";

// TOTP 시험 도구. 교사 로그인·계정 관리 시험이 함께 쓴다.

/** 지금(가짜 시계 포함) 또는 at 시각의 TOTP 코드 */
export function codeFor(secret: string, at: Date = new Date()): string {
  return generateSync({ secret, epoch: Math.floor(at.getTime() / 1000) });
}

/** 허용 범위(±1 step)의 어느 코드와도 다른 6자리 */
export function wrongCode(secret: string, at: Date = new Date()): string {
  const valid = new Set([-30_000, 0, 30_000].map((offset) => codeFor(secret, new Date(at.getTime() + offset))));
  return ["000000", "000001", "000002", "000003"].find((c) => !valid.has(c))!;
}

export function secretFromUri(uri: string): string {
  const secret = new URL(uri).searchParams.get("secret");
  if (!secret) throw new Error("otpauth URI에 secret이 없습니다.");
  return secret;
}
