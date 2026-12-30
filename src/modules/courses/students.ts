import { Prisma } from "@/generated/prisma/client";
import type { StudentStatus } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { courseLabel } from "@/lib/format";
import { record } from "@/modules/audit";
import { leaveLink, linkGroupOf, lockLinkGroup, revokeLogins } from "./link-members";
import { isCodeHashConflict, withNewCodes } from "./codes";
import { assertWritable, loadOwnCourse, lockCourse, lockStudent } from "./scope";

// 학생(명단 행) 서비스. 모든 함수는 teacherId·courseId로 강좌 소유를 다시 확인하고(loadOwnCourse), 학생 조회에는 courseId 조건을 건다.
// 평문 코드는 발급·재발급 반환값에만 있다. audit meta에는 번호·개수만 싣고 이름·코드는 싣지 않는다(개인정보·비밀).

export type StudentView = { id: string; number: number; name: string | null; status: StudentStatus; codeIssuedAt: string };
/** 명단 한 줄. `lastSeenAt`은 남아 있는 세션의 last_seen_at 중 가장 늦은 값이다(5분 간격으로 적히고, 끝난 세션은 30일 뒤 지워진다). */
export type RosterStudent = StudentView & { lastSeenAt: string | null };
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

export async function listStudents(teacherId: string, courseId: string): Promise<RosterStudent[]> {
  await loadOwnCourse(teacherId, courseId);
  const [students, seen] = await Promise.all([
    db.student.findMany({ where: { courseId }, select: VIEW, orderBy: { number: "asc" } }),
    db.session.groupBy({ by: ["studentId"], where: { student: { courseId, course: { teacherId } } }, _max: { lastSeenAt: true } }),
  ]);
  const lastSeen = new Map(seen.map((row) => [row.studentId, row._max.lastSeenAt]));
  return students.map((row) => ({ ...toStudentView(row), lastSeenAt: lastSeen.get(row.id)?.toISOString() ?? null }));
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

/** 읽기 전용 학년도에서 허용하는 변경은 비활성화뿐이다(코드가 유출됐을 때 끊을 수단). 다시 활성화하거나 이름·번호를 바꾸는 것은 막는다. */
const isDeactivationOnly = (patch: StudentPatch) => Object.keys(patch).length === 1 && patch.status === "inactive";

/**
 * 이름·번호·상태 변경. 코드는 바뀌지 않는다. inactive로 바꾸면 그 학생의 세션·remember를 같은 트랜잭션에서 모두 폐기한다
 * (로그인은 막혀 있지만 이미 발급된 세션·토큰이 남아 있으면 안 된다).
 * 잠금 순서: 강좌(번호를 바꿀 때) → 학생 행 → remember 토큰 → 세션 → 학생 UPDATE. 학생 행을 먼저 잠가야 진행 중인 로그인과 직렬화된다.
 */
export async function updateStudent(teacherId: string, courseId: string, studentId: string, patch: StudentPatch, at: Date): Promise<StudentView> {
  const course = await loadOwnCourse(teacherId, courseId);
  if (!isDeactivationOnly(patch)) assertWritable(course);
  try {
    return await db.$transaction(async (tx) => {
      // 이름 바꿈·비활성화는 묶음 전체의 로그인을 끊으므로(ADR 0038 4절) 묶음 전체를 잠근다. 묶이지 않았으면 빈 목록이다.
      let linked: { studentId: string }[] = [];
      if (patch.name !== undefined || patch.status === "inactive") {
        const locked = await lockLinkGroup(tx, teacherId, [studentId], [courseId]);
        if (!locked) throw staleRoster();
        linked = locked;
      } else if (patch.number !== undefined) await lockCourse(tx, courseId);
      if (!(await lockStudent(tx, courseId, studentId))) throw notFound();
      const before = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId }, select: { number: true, name: true } });
      const renamed = patch.name !== undefined && patch.name !== before.name;
      // 묶이지 않은 학생의 이름을 바꾸는 것(빈 자리에 이름 붙이기 등)은 로그인을 끊지 않는다.
      if (patch.status === "inactive" || (renamed && linked.length > 0)) await revokeLogins(tx, [studentId, ...linked.map((m) => m.studentId)], at);
      if (renamed) await leaveLink(tx, { teacherId }, studentId);
      await tx.student.updateMany({ where: { id: studentId, courseId }, data: patch });
      const row = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId }, select: VIEW });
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

export type LinkedRow = { id: string; courseId: string; courseLabel: string; number: number; name: string | null };

const linkedRows = async (teacherId: string, studentIds: string[]): Promise<LinkedRow[]> =>
  (
    await db.student.findMany({
      where: { id: { in: studentIds }, course: { teacherId } },
      select: { id: true, courseId: true, number: true, name: true, course: { select: { subject: true, grade: true, classNo: true } } },
      orderBy: [{ course: { subject: "asc" } }, { id: "asc" }],
    })
  ).map(({ course, ...s }) => ({ ...s, courseLabel: courseLabel(course) }));

/** 이 학생과 묶인 다른 과목의 행(재발급 화면, ADR 0038 4절). */
export async function linkedOthers(teacherId: string, courseId: string, studentId: string): Promise<LinkedRow[]> {
  await loadOwnCourse(teacherId, courseId);
  if (!(await db.student.findFirst({ where: { id: studentId, courseId, course: { teacherId } }, select: { id: true } }))) throw notFound();
  const ids = (await linkGroupOf(db, teacherId, [studentId])).map((m) => m.studentId).filter((id) => id !== studentId);
  return linkedRows(teacherId, ids);
}

export type ReissueResult = IssuedStudent & { linked: (LinkedRow & { code: string })[] };

/**
 * 코드 재발급: 새 코드 + 그 학생(묶였으면 묶음 전체, ADR 0038)의 세션·remember 전부 폐기 + audit를 한 트랜잭션으로 처리한다.
 * withLinked면 묶인 과목의 코드도 함께 새로 만든다. 평문 코드는 반환값에만 있다.
 * 구 코드는 즉시 로그인할 수 없고(code_hash 교체), 구 세션은 401, remember는 401이 된다.
 * 읽기 전용 학년도에서도 된다(코드가 유출됐을 때 끊을 수단).
 * 잠금 순서: 강좌 → 학생 행(묶음 전체) → remember 토큰 → 세션 → 학생 UPDATE(ADR 0013의 "토큰 먼저"). 학생 행을 먼저 잠가야, 구 코드로 조회한 뒤
 * 트랜잭션을 여는 로그인이 폐기 뒤에 새 세션·remember를 만들 수 없다(로그인도 첫 문장에서 같은 행을 잠그고 code_hash를 다시 확인한다).
 */
export async function reissueCode(teacherId: string, courseId: string, studentId: string, at: Date, withLinked = false): Promise<ReissueResult> {
  await loadOwnCourse(teacherId, courseId);
  const expected = withLinked ? (await linkedOthers(teacherId, courseId, studentId)).length : 0;
  return withNewCodes(1 + expected, ([issued, ...extra]) =>
    db.$transaction(async (tx) => {
      const locked = await lockLinkGroup(tx, teacherId, [studentId], [courseId]);
      if (!locked) throw staleRoster();
      if (!(await lockStudent(tx, courseId, studentId))) throw notFound();
      const others = locked.filter((m) => m.studentId !== studentId);
      if (withLinked && others.length !== extra.length) throw staleRoster();
      await revokeLogins(tx, [studentId, ...others.map((m) => m.studentId)], at);
      const replace = async (member: { studentId: string; courseId: string }, code: { code: string; codeHash: string }) => {
        await tx.student.updateMany({ where: { id: member.studentId, courseId: member.courseId, course: { teacherId } }, data: { codeHash: code.codeHash, codeIssuedAt: at } });
        const row = await tx.student.findFirstOrThrow({ where: { id: member.studentId, courseId: member.courseId }, select: VIEW });
        await record({ actorType: "teacher", actorId: teacherId, courseId: member.courseId, action: "student.code_reissue", target: member.studentId, meta: { number: row.number } }, tx);
        return row;
      };
      const row = await replace({ studentId, courseId }, issued);
      const linked: ReissueResult["linked"] = [];
      if (withLinked) {
        for (const [i, member] of others.entries()) {
          const other = await replace(member, extra[i]);
          const course = await tx.course.findFirstOrThrow({ where: { id: member.courseId, teacherId }, select: { subject: true, grade: true, classNo: true } });
          linked.push({ id: member.studentId, courseId: member.courseId, courseLabel: courseLabel(course), number: other.number, name: other.name, code: extra[i].code });
        }
      }
      return { student: toStudentView(row), code: issued.code, linked };
    }),
  );
}

/**
 * 다른 내 강좌로 이동. 대상 강좌도 내 강좌여야 하고(아니면 403), 옮길 번호(number, 없으면 지금 번호)가 이미 있으면 409다(비활성 학생의 번호도 같다). 코드는 그대로다.
 * 이동하면 그 학생의 세션·remember를 모두 폐기한다: 세션은 학생 id에 묶여 있어 기술적으로는 계속 유효하지만,
 * 학생이 보던 강좌가 바뀌었고 remember는 강좌별 ON/OFF 설정(ADR 0013)이 다른 강좌로 옮겨 가면 의미가 달라지므로
 * 새 강좌의 조건으로 다시 로그인하게 하는 편이 안전하다.
 * 묶음에서는 빠진다(교사가 다시 묶는다, ADR 0038).
 * 잠금 순서: 두 강좌와 묶인 강좌(id 순서) → 학생 행(묶인 학생 포함) → remember 토큰 → 세션 → 학생 UPDATE.
 */
/** unlinked: 두 과목 묶음에서 빠졌는지(화면이 알린다, ADR 0038). */
export async function moveStudent(teacherId: string, courseId: string, studentId: string, targetCourseId: string, at: Date, number?: number): Promise<{ student: StudentView; unlinked: boolean }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  if (targetCourseId === courseId) throw new HttpError(400, "같은 강좌로는 이동할 수 없습니다.", "invalid_request");
  assertWritable(await loadOwnCourse(teacherId, targetCourseId));
  try {
    return await db.$transaction(async (tx) => {
      // 묶인 학생이면 묶음의 학생 행까지 함께 잠근다(ADR 0038 4절).
      const linked = await lockLinkGroup(tx, teacherId, [studentId], [courseId, targetCourseId]);
      if (!linked) throw staleRoster();
      if (!(await lockStudent(tx, courseId, studentId))) throw notFound();
      const before = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId }, select: { number: true } });
      await revokeLogins(tx, [studentId, ...linked.map((m) => m.studentId)], at);
      const unlinked = await leaveLink(tx, { teacherId }, studentId); // 학생 UPDATE 전에: 구성원의 외래 키가 강좌를 가리킨다
      await tx.student.updateMany({ where: { id: studentId, courseId }, data: { courseId: targetCourseId, number } });
      const row = await tx.student.findFirstOrThrow({ where: { id: studentId, courseId: targetCourseId }, select: VIEW });
      await record(
        { actorType: "teacher", actorId: teacherId, courseId, action: "student.move", target: studentId, meta: { number: row.number, previousNumber: before.number, fromCourseId: courseId, toCourseId: targetCourseId } },
        tx,
      );
      return { student: toStudentView(row), unlinked };
    });
  } catch (error) {
    if (isNumberConflict(error)) throw new HttpError(409, "대상 강좌에 같은 번호의 학생이 이미 있습니다.", "number_taken");
    throw error;
  }
}
