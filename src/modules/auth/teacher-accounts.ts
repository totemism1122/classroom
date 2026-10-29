import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { generateTempPassword, hashPassword } from "./password";
import { limitKey } from "./rate-limit";
import { revokeAllForTeacher } from "./session";

// 교사 계정 관리 (owner 전용, ADR 0014). 호출하는 라우트가 requireTeacher(undefined, { ownerOnly: true })를 통과한 뒤에만 부른다.
// 임시 비밀번호 평문은 반환값(응답)에만 있고 DB·audit에는 없다.

export const TEMP_PASSWORD_DAYS = 7;
const TEMP_PASSWORD_MS = TEMP_PASSWORD_DAYS * 24 * 3600_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new HttpError(404, "교사를 찾을 수 없습니다.");

/** 목록에 내보내는 열. 해시·TOTP 비밀은 포함하지 않는다. */
const PUBLIC_FIELDS = {
  id: true,
  email: true,
  role: true,
  mustChangePassword: true,
  tempPasswordExpiresAt: true,
  totpEnabledAt: true,
  disabledAt: true,
} satisfies Prisma.TeacherSelect;

export type TeacherSummary = Prisma.TeacherGetPayload<{ select: typeof PUBLIC_FIELDS }>;

export type IssuedTeacher = { teacher: TeacherSummary; tempPassword: string; expiresAt: Date };

export async function listTeachers(): Promise<TeacherSummary[]> {
  return db.teacher.findMany({ select: PUBLIC_FIELDS, orderBy: { email: "asc" } });
}

/** 동료 교사 초대: 교사 행(role teacher)과 임시 비밀번호. 이메일 중복은 409. email은 정규화된 값이어야 한다. */
export async function inviteTeacher(ownerId: string, email: string, at: Date): Promise<IssuedTeacher> {
  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);
  const expiresAt = new Date(at.getTime() + TEMP_PASSWORD_MS);
  try {
    const teacher = await db.$transaction(async (tx) => {
      const created = await tx.teacher.create({
        data: { email, passwordHash, role: "teacher", mustChangePassword: true, tempPasswordExpiresAt: expiresAt },
        select: PUBLIC_FIELDS,
      });
      await record({ actorType: "teacher", actorId: ownerId, action: "teacher.invite", target: created.id }, tx);
      return created;
    });
    return { teacher, tempPassword, expiresAt };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new HttpError(409, "이미 등록된 이메일입니다.");
    }
    throw error;
  }
}

/**
 * 새 임시 비밀번호를 발급하고 그 교사의 TOTP·세션을 모두 폐기한다. 다시 첫 로그인 절차를 거친다.
 * 이메일 키의 로그인 잠금도 풀어, 잠겨 있던 교사가 새 임시 비밀번호로 들어올 수 있게 한다.
 */
export async function resetTeacher(ownerId: string, teacherId: string, at: Date): Promise<IssuedTeacher> {
  if (!UUID.test(teacherId)) throw notFound();
  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);
  const expiresAt = new Date(at.getTime() + TEMP_PASSWORD_MS);
  const teacher = await db.$transaction(async (tx) => {
    const current = await tx.teacher.findUnique({ where: { id: teacherId }, select: { email: true, disabledAt: true } });
    if (!current) throw notFound();
    if (current.disabledAt) throw new HttpError(409, "비활성화된 교사입니다.");
    const updated = await tx.teacher.update({
      where: { id: teacherId },
      data: {
        passwordHash,
        mustChangePassword: true,
        tempPasswordExpiresAt: expiresAt,
        totpSecretEnc: null,
        totpEnabledAt: null,
        totpPendingSecretEnc: null,
      },
      select: PUBLIC_FIELDS,
    });
    await revokeAllForTeacher(teacherId, at, tx);
    await tx.loginAttempt.deleteMany({ where: { key: limitKey("teacher:email", current.email) } });
    await record({ actorType: "teacher", actorId: ownerId, action: "teacher.reset", target: teacherId }, tx);
    return updated;
  });
  return { teacher, tempPassword, expiresAt };
}

/** 로그인을 막고 세션을 모두 폐기한다. 이미 비활성이면 그대로 둔다. 자기 자신은 403. */
export async function disableTeacher(ownerId: string, teacherId: string, at: Date): Promise<TeacherSummary> {
  if (!UUID.test(teacherId)) throw notFound();
  if (teacherId === ownerId) throw new HttpError(403, "자기 자신은 비활성화할 수 없습니다.");
  return db.$transaction(async (tx) => {
    const current = await tx.teacher.findUnique({ where: { id: teacherId }, select: { disabledAt: true } });
    if (!current) throw notFound();
    const updated = await tx.teacher.update({
      where: { id: teacherId },
      data: { disabledAt: current.disabledAt ?? at },
      select: PUBLIC_FIELDS,
    });
    await revokeAllForTeacher(teacherId, at, tx);
    if (!current.disabledAt) await record({ actorType: "teacher", actorId: ownerId, action: "teacher.disable", target: teacherId }, tx);
    return updated;
  });
}
