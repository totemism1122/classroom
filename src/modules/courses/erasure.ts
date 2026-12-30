import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { studentLabel } from "@/lib/format";
import { now, today } from "@/lib/time";
import { record } from "@/modules/audit";
import { studentLimitKeys } from "@/modules/auth/rate-limit";
import { removeStored } from "@/modules/files/storage";
import { conflict, guardConflict } from "@/modules/problems/units";
import { dropIfSingle, lockLinkGroup, revokeLogins } from "./link-members";

// 학생 개인 삭제(ADR 0028 2~6절). 화면(교사)과 scripts/reapply-erasures.ts(운영자)가 같은 삭제를 쓴다.

/** 지우는 표와 순서(ADR 0028 3절). students를 가리키는 외래 키·student_id 열이 있는 표는 모두 여기에 있어야 한다(tests/db/student-erasure.test.ts가 스키마와 대조한다). */
export const ERASE_TABLES = [
  "ai_messages",
  "ai_threads",
  "entry_attachments",
  "cell_notes",
  "sheet_entry_versions",
  "sheet_due_extensions",
  "sheet_entries",
  "student_link_members",
  "notifications",
  "remember_tokens",
  "sessions",
  "students",
] as const;

type EraseTable = (typeof ERASE_TABLES)[number];
export type EraseCounts = Record<EraseTable | "login_attempts", number>;

export type ErasureTarget = { id: string; courseId: string; number: number; name: string | null; status: "active" | "inactive" };
export type ErasurePreview = { student: ErasureTarget; confirmText: string; counts: EraseCounts };
export type ErasureResult = { studentId: string; erasedOn: string; counts: EraseCounts };

/** 교사가 지울 때는 담당 교사와 그 강좌. 운영자 스크립트는 학생 id만 조건이다(ADR 0028 6절). */
export type EraseScope = { teacherId: string; courseId: string } | null;

const notFound = () => new HttpError(404, "학생을 찾을 수 없습니다.");

/** 확인 입력: "번호 이름"(이름이 없으면 번호). */
const confirmTextOf = (s: { number: number; name: string | null }) => (s.name ? `${s.number} ${s.name}` : String(s.number));

async function findTarget(client: Prisma.TransactionClient, scope: EraseScope, studentId: string, lock: boolean): Promise<ErasureTarget> {
  const owned = scope ? Prisma.sql`AND s.course_id = ${scope.courseId}::uuid AND c.teacher_id = ${scope.teacherId}::uuid` : Prisma.empty;
  const [row] = await client.$queryRaw<ErasureTarget[]>`
    SELECT s.id, s.course_id AS "courseId", s.number, s.name, s.status::text AS status
    FROM students s JOIN courses c ON c.id = s.course_id
    WHERE s.id = ${studentId}::uuid ${owned} ${lock ? Prisma.sql`FOR UPDATE OF s` : Prisma.empty}`;
  if (!row) throw notFound();
  return row;
}

/** 표마다의 삭제 조건. 학생 자료 표는 student_id에 교사 소유 조건을 더한다. 알림은 받는 교사가 조건이다(지운 강좌의 알림은 course_id가 NULL이다). */
function conditions(scope: EraseScope, studentId: string): Record<EraseTable, Prisma.Sql> {
  const courses = scope ? Prisma.sql`SELECT id FROM courses WHERE teacher_id = ${scope.teacherId}::uuid` : Prisma.sql`SELECT id FROM courses`;
  const entries = Prisma.sql`SELECT e.id FROM sheet_entries e JOIN sheet_templates t ON t.id = e.template_id WHERE t.course_id IN (${courses})`;
  const mine = Prisma.sql`student_id = ${studentId}::uuid`;
  const inCourses = Prisma.sql`${mine} AND course_id IN (${courses})`;
  const inEntries = Prisma.sql`${mine} AND entry_id IN (${entries})`;
  return {
    ai_messages: inCourses,
    ai_threads: inCourses,
    entry_attachments: inEntries,
    cell_notes: inEntries,
    sheet_entry_versions: inEntries,
    sheet_due_extensions: Prisma.sql`${mine} AND template_id IN (SELECT id FROM sheet_templates WHERE course_id IN (${courses}))`,
    sheet_entries: Prisma.sql`${mine} AND id IN (${entries})`,
    student_link_members: inCourses,
    notifications: scope ? Prisma.sql`${mine} AND teacher_id = ${scope.teacherId}::uuid` : mine,
    remember_tokens: mine,
    sessions: mine,
    students: Prisma.sql`id = ${studentId}::uuid AND course_id IN (${courses})`,
  };
}

async function countRows(client: Prisma.TransactionClient, scope: EraseScope, studentId: string): Promise<EraseCounts> {
  const where = conditions(scope, studentId);
  const counts = {} as EraseCounts;
  for (const table of ERASE_TABLES) {
    const [row] = await client.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ${Prisma.raw(table)} WHERE ${where[table]}`;
    counts[table] = row.n;
  }
  counts.login_attempts = await client.loginAttempt.count({ where: { key: { in: studentLimitKeys(studentId) } } });
  return counts;
}

export async function previewErasure(scope: EraseScope, studentId: string): Promise<ErasurePreview> {
  return db.$transaction(async (tx) => {
    const student = await findTarget(tx, scope, studentId, false);
    return { student, confirmText: confirmTextOf(student), counts: await countRows(tx, scope, studentId) };
  });
}

/** 감사 meta에서 학생을 알아볼 수 있는 키. 새 키는 tests/unit/audit-meta-static.test.ts가 분류를 요구한다. */
export const IDENTIFYING_META_KEYS = ["number", "previousNumber", "studentNumber", "ua"];

// 감사 기록의 학생 식별값을 지운다(ADR 0028 5절). 강좌 조건을 걸지 않는다: 지운 강좌의 기록도 남기지 않는다. 학생 식별값이 아닌 교사 id·target은 둔다.
async function anonymizeAudit(tx: Prisma.TransactionClient, studentId: string): Promise<void> {
  const entries = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM sheet_entries WHERE student_id = ${studentId}::uuid`;
  const targets = [studentId, ...entries.map((e) => e.id)];
  await tx.$executeRaw`
    UPDATE audit_log SET
      actor_id = CASE WHEN actor_id = ${studentId}::uuid THEN NULL ELSE actor_id END,
      target = CASE WHEN target = ANY(${targets}) THEN NULL ELSE target END,
      meta = meta - ${IDENTIFYING_META_KEYS}::text[]
    WHERE actor_id = ${studentId}::uuid OR target = ANY(${targets})`;
}

/** 복구 뒤에도 다시 지울 수 있게, 비활성이 아닌 owner에게 uuid와 날짜만 알린다(ADR 0028 6절). */
async function notifyOwners(tx: Prisma.TransactionClient, studentId: string, erasedOn: string): Promise<void> {
  const owners = await tx.teacher.findMany({ where: { role: "owner", disabledAt: null }, select: { id: true } });
  await tx.notification.createMany({
    data: owners.map((owner) => ({
      teacherId: owner.id,
      kind: "student_erased",
      body: `학생 자료를 삭제했습니다. 운영 노트에 적어 주세요. 학생 ID ${studentId}, 삭제일 ${erasedOn}`,
    })),
  });
}

// 교착·외래 키 실패는 409로 바꾼다(다시 누른다). 원시 SQL의 실패는 P2003·P2034가 아니라 P2010이라 SQLSTATE로도 본다.
const RETRYABLE = new Set(["23503", "40P01", "40001"]);
async function guardRawConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await guardConflict(run);
  } catch (error) {
    const { meta } = error as { meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } };
    if (RETRYABLE.has(meta?.driverAdapterError?.cause?.originalCode ?? "")) throw conflict();
    throw error;
  }
}

type EraseOptions = {
  scope: EraseScope;
  studentId: string;
  /** 잠근 학생 행을 보고 거절할 수 있다(throw). */
  check: (student: ErasureTarget) => void;
  notify: boolean;
};

async function erase({ scope, studentId, check, notify }: EraseOptions): Promise<ErasureResult> {
  const erasedOn = today(now());
  let storageKeys: string[] = [];
  const counts = await guardRawConflict(() =>
    db.$transaction(async (tx) => {
      const teacherId = scope?.teacherId ?? null;
      // 묶인 학생이면 묶음의 학생 행을 먼저 NO KEY UPDATE로 잠근 뒤 지울 학생만 FOR UPDATE로 올린다(ADR 0038 4절).
      const membership = () => tx.studentLinkMember.findFirst({ where: { studentId, ...(teacherId ? { course: { teacherId } } : {}) }, select: { linkId: true } });
      const link = await membership();
      const group = link ? await lockLinkGroup(tx, teacherId, [studentId], []) : [];
      if (!group) throw conflict();
      // 아래가 학생 행을 잠근다. 이 학생을 가리키는 INSERT(외래 키 검사)는 커밋까지 기다렸다가 실패한다.
      const student = await findTarget(tx, scope, studentId, true);
      // 잠금을 기다리는 사이에 묶였거나 풀렸으면 다시 한다(한 명짜리 묶음이 남지 않게).
      if ((await membership())?.linkId !== link?.linkId) throw conflict();
      check(student);
      // 묶였으면 다른 과목의 로그인도 끊는다. 이 학생의 것은 아래에서 행째 지운다.
      await revokeLogins(tx, group.map((m) => m.studentId), now());
      await anonymizeAudit(tx, studentId);
      const where = conditions(scope, studentId);
      const done = {} as EraseCounts;
      for (const table of ERASE_TABLES) {
        if (table === "students") {
          // SetNull·CASCADE 표는 남아도 학생 삭제가 성공하므로 student_id만으로 다시 센다.
          const [left] = await tx.$queryRaw<{ n: number }[]>`
            SELECT ((SELECT count(*) FROM notifications WHERE student_id = ${studentId}::uuid)
              + (SELECT count(*) FROM sessions WHERE student_id = ${studentId}::uuid)
              + (SELECT count(*) FROM remember_tokens WHERE student_id = ${studentId}::uuid))::int AS n`;
          if (left.n > 0) throw new Error("학생 삭제 직전에 남은 알림·세션·remember가 있어 되돌립니다.");
        }
        if (table === "entry_attachments") {
          const rows = await tx.$queryRaw<{ storage_key: string }[]>`DELETE FROM entry_attachments WHERE ${where[table]} RETURNING storage_key`;
          storageKeys = rows.map((r) => r.storage_key);
          done[table] = rows.length;
        } else {
          done[table] = await tx.$executeRaw`DELETE FROM ${Prisma.raw(table)} WHERE ${where[table]}`;
        }
      }
      if (link) await dropIfSingle(tx, { teacherId }, link.linkId);
      done.login_attempts = (await tx.loginAttempt.deleteMany({ where: { key: { in: studentLimitKeys(studentId) } } })).count;
      if (notify) await notifyOwners(tx, studentId, erasedOn);
      await record(
        { actorType: scope ? "teacher" : "system", actorId: scope?.teacherId ?? null, courseId: student.courseId, action: "student.erase", meta: done },
        tx,
      );
      return done;
    }),
  );
  await removeStored(storageKeys); // 커밋 뒤에 지운다. 실패하면 worker의 고아 파일 정리가 지운다(ADR 0028 4절).
  return { studentId, erasedOn, counts };
}

function assertConfirmed(student: ErasureTarget, confirm: unknown): void {
  if (confirm !== confirmTextOf(student)) {
    throw new HttpError(400, `확인 입력이 다릅니다. "${studentLabel(student)}" 학생을 지우려면 "${confirmTextOf(student)}"를 그대로 입력해 주세요.`, "confirm_mismatch");
  }
}

/** 담당 교사의 삭제(ADR 0028 2절): 비활성 학생만, 확인 입력이 맞아야 한다. */
export function eraseStudent(scope: NonNullable<EraseScope>, studentId: string, confirm: unknown): Promise<ErasureResult> {
  return erase({
    scope,
    studentId,
    notify: true,
    check: (student) => {
      if (student.status === "active") throw new HttpError(409, "학생을 먼저 비활성화해 주세요.", "student_active");
      assertConfirmed(student, confirm);
    },
  });
}

/** 운영자의 첫 삭제(ADR 0028 6절): 비활성 검사는 없고 확인 입력은 필요하다. */
export const eraseByOperator = (studentId: string, confirm: string) =>
  erase({ scope: null, studentId, notify: false, check: (student) => assertConfirmed(student, confirm) });

/** 복구 뒤 재적용(ADR 0028 6절): 운영 노트에 있는 uuid만 넘긴다. 없는 학생은 null. */
export async function reapplyErasure(studentId: string): Promise<ErasureResult | null> {
  try {
    return await erase({ scope: null, studentId, notify: false, check: () => {} });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}
