import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { now } from "@/lib/time";

// __Host- 접두사: 브라우저가 Secure · Path=/ · Domain 없음을 강제한다.
export const SESSION_COOKIE = "__Host-classroom_session";

export const STUDENT_SESSION_SECONDS = 12 * 3600;
export const TEACHER_SESSION_SECONDS = 8 * 3600;
/** 교사 비밀번호 통과 후 TOTP 입력까지만 쓰는 임시 세션 */
export const MFA_SESSION_SECONDS = 10 * 60;

/** last_seen_at 갱신 최소 간격: 매 요청마다 쓰지 않는다 */
export const LAST_SEEN_INTERVAL_MS = 5 * 60_000;

// Secure를 끄는 옵션은 두지 않는다. 개발도 localhost(브라우저가 Secure 쿠키를 허용)나 HTTPS로 한다.
const COOKIE_ATTRS = ["Path=/", "HttpOnly", "Secure", "SameSite=Lax"];

export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return [`${SESSION_COOKIE}=${token}`, `Max-Age=${maxAgeSeconds}`, ...COOKIE_ATTRS].join("; ");
}

export function clearedSessionCookie(): string {
  return [`${SESSION_COOKIE}=`, "Max-Age=0", ...COOKIE_ATTRS].join("; ");
}

/** 32바이트 CSPRNG, base64url 43자 */
export function generateSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// 교사 세션은 mfaPending을 반드시 밝힌다(기본값 없음). createSession({ teacherId, mfaPending: false })는
// TOTP 검증을 마친 직후의 로그인 코드와 promoteMfaSession만 부른다.
export type SessionOwner = { studentId: string } | { teacherId: string; mfaPending: boolean };

export type CreatedSession = { token: string; expiresAt: Date; maxAgeSeconds: number };

/** 세션을 만든다. 반환된 token은 쿠키로만 내보내고 어디에도 저장하지 않는다(DB에는 해시만). */
export async function createSession(
  owner: SessionOwner,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "session"> = db,
): Promise<CreatedSession> {
  const mfaPending = "teacherId" in owner && owner.mfaPending;
  const maxAgeSeconds =
    "studentId" in owner ? STUDENT_SESSION_SECONDS : mfaPending ? MFA_SESSION_SECONDS : TEACHER_SESSION_SECONDS;
  const token = generateSessionToken();
  const expiresAt = new Date(at.getTime() + maxAgeSeconds * 1000);
  await client.session.create({
    data: {
      tokenHash: hashSessionToken(token),
      studentId: "studentId" in owner ? owner.studentId : null,
      teacherId: "teacherId" in owner ? owner.teacherId : null,
      mfaPending,
      expiresAt,
      lastSeenAt: at,
    },
  });
  return { token, expiresAt, maxAgeSeconds };
}

/** 유효한(미폐기·미만료) 세션과 소유자 요약을 돌려준다. 없으면 null. */
export async function findActiveSession(token: string, at: Date = now()) {
  const session = await db.session.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    select: {
      id: true,
      studentId: true,
      teacherId: true,
      mfaPending: true,
      expiresAt: true,
      lastSeenAt: true,
      revokedAt: true,
      student: { select: { courseId: true, status: true } },
      teacher: { select: { role: true, disabledAt: true } },
    },
  });
  // 세션 만료 비교다. 수업 시간대 검사(절대 규칙 3, access.isOpen)의 대상이 아니다(ADR 0011).
  // expiresAt과 같은 순간부터 만료로 본다.
  if (!session || session.revokedAt || session.expiresAt <= at) return null;

  if (at.getTime() - session.lastSeenAt.getTime() >= LAST_SEEN_INTERVAL_MS) {
    // 같은 값을 읽은 요청끼리만 경쟁하도록 이전 값을 조건에 건다.
    await db.session.updateMany({ where: { id: session.id, lastSeenAt: session.lastSeenAt }, data: { lastSeenAt: at } });
  }
  return session;
}

/** 폐기한 세션 수를 돌려준다 (이미 폐기됐거나 없으면 0) */
export async function revokeSession(
  token: string,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "session"> = db,
): Promise<number> {
  const { count } = await client.session.updateMany({
    where: { tokenHash: hashSessionToken(token), revokedAt: null },
    data: { revokedAt: at },
  });
  return count;
}

/** 학생의 모든 세션을 폐기한다 (코드 재발급 등) */
export async function revokeAllForStudent(
  studentId: string,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "session"> = db,
): Promise<number> {
  const { count } = await client.session.updateMany({ where: { studentId, revokedAt: null }, data: { revokedAt: at } });
  return count;
}

/**
 * TOTP를 통과한 교사의 mfa_pending 세션을 폐기하고 새 토큰으로 정식 세션을 발급한다.
 * 유효한 mfa_pending 교사 세션이 아니면 null. 같은 토큰으로 두 번 승격할 수 없다(조건부 갱신이 한 번만 성공한다).
 * tx를 주면 호출한 쪽의 트랜잭션 안에서 처리한다(비밀번호·TOTP 확정과 함께 커밋되거나 함께 되돌려진다).
 */
export async function promoteMfaSession(
  pendingToken: string,
  at: Date = now(),
  tx?: Prisma.TransactionClient,
): Promise<CreatedSession | null> {
  const pending = await (tx ?? db).session.findUnique({
    where: { tokenHash: hashSessionToken(pendingToken) },
    select: { id: true, teacherId: true, mfaPending: true, expiresAt: true, revokedAt: true },
  });
  if (!pending?.teacherId || !pending.mfaPending || pending.revokedAt || pending.expiresAt <= at) return null;
  const { teacherId } = pending;

  const promote = async (client: Prisma.TransactionClient) => {
    const { count } = await client.session.updateMany({
      where: { id: pending.id, mfaPending: true, revokedAt: null },
      data: { revokedAt: at },
    });
    if (count !== 1) return null;
    return createSession({ teacherId, mfaPending: false }, at, client);
  };
  return tx ? promote(tx) : db.$transaction(promote);
}

/** 교사의 세션을 모두 폐기한다 (비활성화·재발급·비밀번호 변경). except를 주면 그 세션은 남긴다. */
export async function revokeAllForTeacher(
  teacherId: string,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "session"> = db,
  except?: string,
): Promise<number> {
  const { count } = await client.session.updateMany({
    where: { teacherId, revokedAt: null, ...(except ? { id: { not: except } } : {}) },
    data: { revokedAt: at },
  });
  return count;
}
