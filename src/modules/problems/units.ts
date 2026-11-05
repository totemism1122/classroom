import { Prisma } from "@/generated/prisma/client";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { assertWritable, loadOwnCourse, lockCourse } from "@/modules/courses/scope";

// 소단원 서비스(ADR 0018, 0014). 소단원은 강좌 소속이고 소유 기준은 courses.teacher_id다.
// 교사 함수는 teacherId·courseId로 강좌 소유를 다시 확인하고(loadOwnCourse), 소단원 조회에는 courseId와 course.teacherId 조건을 건다.
// 남의 강좌 id는 라우트 가드와 loadOwnCourse가 403으로 막고, 내 강좌 경로에 남의 소단원 id를 넣으면 404다(존재 여부를 알리지 않는다).

export const DIFFICULTIES: readonly ProblemDifficulty[] = ["low", "mid", "high"];

export type UnitView = {
  id: string;
  chapter: string;
  section: string;
  title: string;
  sort: number;
  solutionVisible: Record<ProblemDifficulty, boolean>;
};
export type TeacherUnitView = UnitView & { problemCount: number };

const UNIT_SELECT = {
  id: true,
  chapter: true,
  section: true,
  title: true,
  sort: true,
  solutionVisibleLow: true,
  solutionVisibleMid: true,
  solutionVisibleHigh: true,
} satisfies Prisma.UnitSelect;

type UnitRow = Prisma.UnitGetPayload<{ select: typeof UNIT_SELECT }>;

const toUnitView = (row: UnitRow): UnitView => ({
  id: row.id,
  chapter: row.chapter,
  section: row.section,
  title: row.title,
  sort: row.sort,
  solutionVisible: { low: row.solutionVisibleLow, mid: row.solutionVisibleMid, high: row.solutionVisibleHigh },
});

const unitNotFound = () => new HttpError(404, "소단원을 찾을 수 없습니다.");
export const conflict = () => new HttpError(409, "그 사이 바뀐 내용이 있습니다. 새로고침한 뒤 다시 시도해 주세요.", "conflict");

/**
 * 동시 요청과 부딪쳐 트랜잭션이 실패한 경우를 409로 바꾼다: 참조하려던 행이 그 사이 지워졌거나(FK 위반 P2003: 참조 행은 있는데 blob이 없는 상태는 생기지 않는다),
 * 교착·쓰기 충돌로 PostgreSQL이 트랜잭션을 되돌렸을 때(P2034, 40P01·40001). 다시 시도하면 된다.
 */
export async function guardConflict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2003" || error.code === "P2034")) throw conflict();
    throw error;
  }
}

/** 내 강좌의 소단원 한 개(행 전체). 없거나 남의 강좌 소속이면 404. 문항 서비스도 이것으로 소속을 확인한다. */
export async function findOwnUnit(
  client: Pick<Prisma.TransactionClient, "unit">,
  teacherId: string,
  courseId: string,
  unitId: string,
) {
  const unit = await client.unit.findFirst({ where: { id: unitId, courseId, course: { teacherId } }, select: UNIT_SELECT });
  if (!unit) throw unitNotFound();
  return unit;
}

export async function listUnits(teacherId: string, courseId: string): Promise<TeacherUnitView[]> {
  await loadOwnCourse(teacherId, courseId);
  const rows = await db.unit.findMany({
    where: { courseId, course: { teacherId } },
    select: { ...UNIT_SELECT, _count: { select: { problems: true } } },
    orderBy: [{ sort: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => ({ ...toUnitView(row), problemCount: row._count.problems }));
}

export type UnitInput = { chapter: string; section: string; title: string };
export type UnitPatch = Partial<UnitInput> & { solutionVisibleLow?: boolean; solutionVisibleMid?: boolean; solutionVisibleHigh?: boolean };

export async function createUnit(teacherId: string, courseId: string, input: UnitInput): Promise<UnitView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockCourse(tx, courseId); // 같은 강좌의 소단원 추가·순서 변경을 줄 세운다
      const last = await tx.unit.aggregate({ where: { courseId }, _max: { sort: true } });
      const row = await tx.unit.create({ data: { courseId, ...input, sort: (last._max.sort ?? 0) + 1 }, select: UNIT_SELECT });
      return toUnitView(row);
    }),
  );
}

export async function updateUnit(teacherId: string, courseId: string, unitId: string, patch: UnitPatch): Promise<UnitView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const updated = await db.unit.updateMany({ where: { id: unitId, courseId, course: { teacherId } }, data: patch });
  if (updated.count === 0) throw unitNotFound();
  return toUnitView(await findOwnUnit(db, teacherId, courseId, unitId));
}

/** 소단원 삭제. 문항이 남아 있으면 409(문항은 소단원을 지우기 전에 하나씩 지운다. 삭제 확인 없는 연쇄 삭제를 두지 않는다). */
export async function deleteUnit(teacherId: string, courseId: string, unitId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  try {
    const deleted = await db.unit.deleteMany({ where: { id: unitId, courseId, course: { teacherId }, problems: { none: {} } } });
    if (deleted.count === 1) return;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003")) throw error; // 동시에 문항이 생겼다: 아래에서 409
  }
  await findOwnUnit(db, teacherId, courseId, unitId); // 없으면 404
  throw new HttpError(409, "문항이 남아 있는 소단원은 지울 수 없습니다. 문항을 먼저 지워 주세요.", "unit_not_empty");
}

/** 순서 변경: 강좌의 모든 소단원 id를 새 순서로 보낸다. 빠졌거나 모르는 id가 있으면(그 사이 추가·삭제) 409. */
export async function reorderUnits(teacherId: string, courseId: string, ids: string[]): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockCourse(tx, courseId);
      const current = await tx.unit.findMany({ where: { courseId, course: { teacherId } }, select: { id: true } });
      if (current.length !== ids.length || !current.every((row) => ids.includes(row.id))) throw conflict();
      for (const [index, id] of ids.entries()) await tx.unit.update({ where: { id }, data: { sort: index + 1 } });
    }),
  );
}

/** 학생: 공개 문항이 하나라도 있는 소단원만, 난이도별 공개 문항 수와 함께. 비공개 문항만 있는 소단원은 보이지 않는다. 해설 공개 설정은 싣지 않는다(answer 응답이 정한다). */
export type StudentUnitView = Pick<UnitView, "id" | "chapter" | "section" | "title" | "sort"> & { problemCounts: Record<ProblemDifficulty, number> };

export async function listStudentUnits(courseId: string): Promise<StudentUnitView[]> {
  const [units, counts] = await Promise.all([
    db.unit.findMany({ where: { courseId }, select: UNIT_SELECT, orderBy: [{ sort: "asc" }, { id: "asc" }] }),
    db.problem.groupBy({ by: ["unitId", "difficulty"], where: { published: true, unit: { courseId } }, _count: { _all: true } }),
  ]);
  const byUnit = new Map<string, Record<ProblemDifficulty, number>>();
  for (const row of counts) {
    const entry = byUnit.get(row.unitId) ?? { low: 0, mid: 0, high: 0 };
    entry[row.difficulty] = row._count._all;
    byUnit.set(row.unitId, entry);
  }
  return units
    .filter((unit) => byUnit.has(unit.id))
    .map((unit) => ({ id: unit.id, chapter: unit.chapter, section: unit.section, title: unit.title, sort: unit.sort, problemCounts: byUnit.get(unit.id)! }));
}
