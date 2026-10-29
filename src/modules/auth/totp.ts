import { generateSecret, generateURI, verifySync } from "otplib";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { limitKey } from "./rate-limit";

// TOTP: 6자리, 30초, ±1 step(직전·다음 코드까지 허용). 비밀은 base32 160비트.
export const TOTP_STEP_SECONDS = 30;
export const TOTP_ISSUER = "Classroom";

export const generateTotpSecret = (): string => generateSecret();

export const buildOtpauthUri = (email: string, secret: string): string =>
  generateURI({ issuer: TOTP_ISSUER, label: email, secret, digits: 6, period: TOTP_STEP_SECONDS });

const WELL_FORMED = /^\d{6}$/;
const normalizeCodeInput = (code: string): string => code.replace(/[\s-]+/g, "");

/** 공백·하이픈을 뺀 입력이 6자리 숫자인가. 아니면 검증에 들어갈 수 없다(호출한 쪽은 실패 횟수에 세지 않는다). */
export const isWellFormedTotpCode = (code: string): boolean => WELL_FORMED.test(normalizeCodeInput(code));

export type TotpCheck = { valid: true; step: number } | { valid: false };

/**
 * 코드가 현재 시각 `at`의 step 또는 그 앞뒤 1 step 안의 값인지 확인한다. 공백·하이픈은 무시한다.
 * 맞으면 코드가 속한 step 번호(UTC 에포크 초 ÷ 30)를 돌려준다. 같은 step의 재사용 거부는 claimTotpStep이 맡는다.
 */
export function verifyTotpCode(secret: string, code: string, at: Date): TotpCheck {
  const token = normalizeCodeInput(code);
  if (!WELL_FORMED.test(token)) return { valid: false };
  const epoch = Math.floor(at.getTime() / 1000);
  const result = verifySync({
    secret,
    token,
    digits: 6,
    period: TOTP_STEP_SECONDS,
    epoch,
    epochTolerance: TOTP_STEP_SECONDS,
  });
  // delta = 맞은 step - 현재 step (-1, 0, +1)
  return result.valid ? { valid: true, step: Math.floor(epoch / TOTP_STEP_SECONDS) + result.delta } : { valid: false };
}

/**
 * 성공한 step을 한 번만 쓸 수 있게 login_attempts에 기록한다(스키마에 "마지막 성공 step" 열이 없다).
 * 키 = HMAC("teacher:totp-used:<teacherId>:<step>"). 이미 있으면 같은 step의 재사용이므로 false.
 * 한 문장 INSERT ... ON CONFLICT DO NOTHING이라 동시 요청 중 하나만 true를 받는다.
 * 행은 step이 유효한 90초가 지나면 의미가 없다. window_started_at으로 정리할 수 있다.
 */
export async function claimTotpStep(
  teacherId: string,
  step: number,
  at: Date,
  client: Pick<Prisma.TransactionClient, "loginAttempt"> = db,
): Promise<boolean> {
  const { count } = await client.loginAttempt.createMany({
    data: [{ key: limitKey("teacher:totp-used", `${teacherId}:${step}`), failCount: 1, windowStartedAt: at }],
    skipDuplicates: true,
  });
  return count === 1;
}
