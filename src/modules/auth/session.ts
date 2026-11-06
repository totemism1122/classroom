import { createHash, randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { now } from "@/lib/time";

// __Host- 접두사: 브라우저가 Secure · Path=/ · Domain 없음을 강제한다.
export const SESSION_COOKIE = "__Host-classroom_session";

export const STUDENT_SESSION_SECONDS = 12 * 3600;
export const TEACHER_SESSION_SECONDS = 8 * 3600;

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

// 교사 세션에는 "비밀번호 교체 전" 표지가 없다. 그 상태는 teachers.must_change_password가 정하고 가드가 요청마다 읽는다(ADR 0021).
export type SessionOwner = { studentId: string } | { teacherId: string };

export type CreatedSession = { token: string; expiresAt: Date; maxAgeSeconds: number };

/** 세션을 만든다. 반환된 token은 쿠키로만 내보내고 어디에도 저장하지 않는다(DB에는 해시만). */
export async function createSession(
  owner: SessionOwner,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "session"> = db,
): Promise<CreatedSession> {
  const maxAgeSeconds = "studentId" in owner ? STUDENT_SESSION_SECONDS : TEACHER_SESSION_SECONDS;
  const token = generateSessionToken();
  const expiresAt = new Date(at.getTime() + maxAgeSeconds * 1000);
  await client.session.create({
    data: {
      tokenHash: hashSessionToken(token),
      studentId: "studentId" in owner ? owner.studentId : null,
      teacherId: "teacherId" in owner ? owner.teacherId : null,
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
      expiresAt: true,
      lastSeenAt: true,
      revokedAt: true,
      student: { select: { courseId: true, status: true } },
      teacher: { select: { role: true, disabledAt: true, mustChangePassword: true } },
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
