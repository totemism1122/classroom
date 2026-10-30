import { Prisma } from "@/generated/prisma/client";
import type { StudentStatus } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { revokeAllRememberForStudent } from "@/modules/auth/remember";
import { revokeAllForStudent } from "@/modules/auth/session";
import { isCodeHashConflict, withNewCodes } from "./codes";
import { assertWritable, loadOwnCourse, lockCourse } from "./scope";

// 학생(명단 행) 서비스. 모든 함수는 teacherId·courseId로 강좌 소유를 다시 확인하고(loadOwnCourse), 학생 조회에는 courseId 조건을 건다.
// 평문 코드는 발급·재발급 반환값에만 있다. audit meta에는 번호·개수만 싣고 이름·코드는 싣지 않는다(개인정보·비밀).

export type StudentView = { id: string; number: number; name: string | null; status: StudentStatus; codeIssuedAt: string };
export type IssuedStudent = { student: StudentView; code: string };

const VIEW = { id: true, number: true, name: true, status: true, codeIssuedAt: true } satisfies Prisma.StudentSelect;
export const toStudentView = (row: Prisma.StudentGetPayload<{ select: typeof VIEW }>): StudentView => ({
  ...row,
  codeIssuedAt: row.codeIssuedAt.toISOString(),
});

const notFound = () => new HttpError(404, "학생을 찾을 수 없습니다.");
const numberTaken = () => new HttpError(409, "이미 사용 중인 번호입니다.", "number_taken");
export const staleRoster = () => new HttpError(409, "명단이 그 사이 바뀌었습니다. 다시 시도해 주세요.", "conflict");
// code_hash 중복은 withNewCodes가 코드를 새로 만들어 다시 시도하도록 그대로 던지고, 그 밖의 unique 위반만 번호 중복으로 본다.
const isNumberConflict = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && !isCodeHashConflict(error);

export async function listStudents(teacherId: string, courseId: string): Promise<StudentView[]> {
  await loadOwnCourse(teacherId, courseId);
  return (await db.student.findMany({ where: { courseId }, select: VIEW, orderBy: { number: "asc" } })).map(toStudentView);
}

/** 학생 한 명 추가 + 코드 발급. 번호가 이미 있으면 409. */
export async function createStudent(
  teacherId: string,
  courseId: string,
  input: { number: number; name: string | null },
  at: Date,
): Promise<IssuedStudent> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return withNewCodes(1, async ([issued]) => {
    try {
      return await db.$transaction(async (tx) => {
        await lockCourse(tx, courseId);
        const row = await tx.student.create({
          data: { courseId, number: input.number, name: input.name, codeHash: issued.codeHash, codeIssuedAt: at },
          select: VIEW,
        });
        await record({ actorType: "teacher", actorId: teacherId, courseId, action: "student.create", target: row.id, meta: { number: row.number } }, tx);
        return { student: toStudentView(row), code: issued.code };
      });
    } catch (error) {
      if (isNumberConflict(error)) throw numberTaken();
      throw error;
    }
  });
}

export type StudentPatch = { name?: string | null; number?: number; status?: StudentStatus };

/**
 * 이름·번호·상태 변경. 코드는 바뀌지 않는다. inactive로 바꾸면 그 학생의 세션·remember를 같은 트랜잭션에서 모두 폐기한다
 * (로그인은 막혀 있지만 이미 발급된 세션·토큰이 남아 있으면 안 된다).
 */
export async function updateStudent(teacherId: string, courseId: string, studentId: string, patch: StudentPatch, at: Date): Promise<StudentView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  try {
    return await db.$transaction(async (tx) => {
      const before = await tx.student.findFirst({ where: { id: studentId, courseId }, select: { number: true } });
      if (!before) throw notFound();
      const { count } = await tx.student.updateMany({ where: { id: studentId, courseId }, data: patch });
      if (count !== 1) throw notFound();
      const row = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId }, select: VIEW });
      if (patch.status === "inactive") {
        await revokeAllForStudent(studentId, at, tx);
        await revokeAllRememberForStudent(studentId, at, tx);
      }
      await record(
        {
          actorType: "teacher",
          actorId: teacherId,
          courseId,
          action: "student.update",
          target: studentId,
          meta: {
            number: row.number,
            fields: Object.keys(patch),
            ...(patch.number !== undefined ? { previousNumber: before.number } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {}),
          },
        },
        tx,
      );
      return toStudentView(row);
    });
  } catch (error) {
    if (isNumberConflict(error)) throw numberTaken();
    throw error;
  }
}

/** 학생 행 삭제(세션·remember는 함께 지워진다). 이후 단계에서 이 학생을 참조하는 자료가 생기면 RESTRICT로 409가 된다. */
export async function deleteStudent(teacherId: string, courseId: string, studentId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  try {
    await db.$transaction(async (tx) => {
      const found = await tx.student.findFirst({ where: { id: studentId, courseId }, select: { number: true } });
      if (!found) throw notFound();
      const { count } = await tx.student.deleteMany({ where: { id: studentId, courseId } });
      if (count !== 1) throw notFound();
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "student.delete", target: studentId, meta: { number: found.number } }, tx);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      throw new HttpError(409, "이 학생의 기록이 있어 삭제할 수 없습니다. 상태를 비활성으로 바꿔 주세요.", "has_records");
    }
    throw error;
  }
}

export type SlotResult = { created: { number: number; code: string }[]; existing: number[] };

/**
 * 인원 수 N으로 번호 1~N 슬롯 선발급(ADR 0007). 이미 있는 번호는 건드리지 않고 existing으로 알린다. 새 번호만 만들고 코드를 발급한다.
 */
export async function issueSlots(teacherId: string, courseId: string, count: number, at: Date): Promise<SlotResult> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const numbersOf = async (client: Pick<typeof db, "student">) =>
    (await client.student.findMany({ where: { courseId }, select: { number: true } })).map((s) => s.number);
  const wanted = Array.from({ length: count }, (_, i) => i + 1);
  // 코드는 트랜잭션 밖에서 먼저 만든다(해시 계산이 잠금을 쥐고 있지 않게). 안에서 다시 계산한 빈 번호가 더 많으면 409.
  const planned = count - (await numbersOf(db)).filter((n) => n <= count).length;
  return withNewCodes(planned, (codes) =>
    db.$transaction(async (tx) => {
      await lockCourse(tx, courseId);
      const have = new Set(await numbersOf(tx));
      const missing = wanted.filter((n) => !have.has(n));
      if (missing.length > codes.length) throw staleRoster();
      if (missing.length > 0) {
        await tx.student.createMany({
          data: missing.map((number, i) => ({ courseId, number, codeHash: codes[i].codeHash, codeIssuedAt: at })),
        });
        await record(
          { actorType: "teacher", actorId: teacherId, courseId, action: "student.slots_issue", meta: { requested: count, created: missing.length } },
          tx,
        );
      }
      return {
        created: missing.map((number, i) => ({ number, code: codes[i].code })),
        existing: wanted.filter((n) => have.has(n)),
      };
    }),
  );
}

/**
 * 코드 재발급: 새 코드 + 그 학생의 세션·remember 전부 폐기 + audit를 한 트랜잭션으로 처리한다.
 * 구 코드는 즉시 로그인할 수 없고(code_hash 교체), 구 세션은 401, remember는 401이 된다.
 */
export async function reissueCode(teacherId: string, courseId: string, studentId: string, at: Date): Promise<IssuedStudent> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return withNewCodes(1, ([issued]) =>
    db.$transaction(async (tx) => {
      const { count } = await tx.student.updateMany({ where: { id: studentId, courseId }, data: { codeHash: issued.codeHash, codeIssuedAt: at } });
      if (count !== 1) throw notFound();
      await revokeAllForStudent(studentId, at, tx);
      await revokeAllRememberForStudent(studentId, at, tx);
      const row = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId }, select: VIEW });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "student.code_reissue", target: studentId, meta: { number: row.number } }, tx);
      return { student: toStudentView(row), code: issued.code };
    }),
  );
}

/**
 * 다른 내 강좌로 이동. 대상 강좌도 내 강좌여야 하고(아니면 403), 같은 번호가 이미 있으면 409다. 코드는 그대로다.
 * 이동하면 그 학생의 세션·remember를 모두 폐기한다: 세션은 학생 id에 묶여 있어 기술적으로는 계속 유효하지만,
 * 학생이 보던 강좌가 바뀌었고 remember는 강좌별 ON/OFF 설정(ADR 0013)이 다른 강좌로 옮겨 가면 의미가 달라지므로
 * 새 강좌의 조건으로 다시 로그인하게 하는 편이 안전하다.
 */
export async function moveStudent(teacherId: string, courseId: string, studentId: string, targetCourseId: string, at: Date): Promise<StudentView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  if (targetCourseId === courseId) throw new HttpError(400, "같은 강좌로는 이동할 수 없습니다.", "invalid_request");
  assertWritable(await loadOwnCourse(teacherId, targetCourseId));
  try {
    return await db.$transaction(async (tx) => {
      const { count } = await tx.student.updateMany({ where: { id: studentId, courseId }, data: { courseId: targetCourseId } });
      if (count !== 1) throw notFound();
      await revokeAllForStudent(studentId, at, tx);
      await revokeAllRememberForStudent(studentId, at, tx);
      const row = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId: targetCourseId }, select: VIEW });
      await record(
        { actorType: "teacher", actorId: teacherId, courseId, action: "student.move", target: studentId, meta: { number: row.number, fromCourseId: courseId, toCourseId: targetCourseId } },
        tx,
      );
      return toStudentView(row);
    });
  } catch (error) {
    if (isNumberConflict(error)) throw new HttpError(409, "대상 강좌에 같은 번호의 학생이 이미 있습니다.", "number_taken");
    throw error;
  }
}
