import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { fromDateColumn, now } from "@/lib/time";
import { getBudgetSnapshot } from "@/modules/ai/budget";
import { record } from "@/modules/audit";

// 학년도. 읽기는 모든 교사, 쓰기(생성·읽기 전용 전환·날짜 고치기·지우기)는 owner만이다(ADR 0014, 0034) - 호출하는 라우트가 requireOwner()를 통과한 뒤에만 쓰기를 부른다.

export type SchoolYearView = { id: string; year: number; startsOn: string; endsOn: string; readOnly: boolean };

const toView = (row: { id: string; year: number; startsOn: Date; endsOn: Date; readOnly: boolean }): SchoolYearView => ({
  id: row.id,
  year: row.year,
  startsOn: row.startsOn.toISOString().slice(0, 10),
  endsOn: row.endsOn.toISOString().slice(0, 10),
  readOnly: row.readOnly,
});

export async function listSchoolYears(): Promise<SchoolYearView[]> {
  return (await db.schoolYear.findMany({ orderBy: { year: "desc" } })).map(toView);
}

type Dates = { startsOn: Date; endsOn: Date };

/**
 * 학년도 만들기와 날짜 고치기가 함께 쓰는 겹침 검사. 트랜잭션 잠금을 먼저 잡아, 동시에 저장되는 두 학년도가 서로 겹치게 되지 않게 한다.
 * 저장하려는 `year` 자신은 뺀다(같은 연도를 또 만들면 유일 제약이 "이미 있는 학년도"로 답한다).
 */
async function assertNoOverlap(tx: Prisma.TransactionClient, year: number, dates: Dates): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('school_years.dates'))`;
  const other = await tx.schoolYear.findFirst({
    where: { year: { not: year }, startsOn: { lte: dates.endsOn }, endsOn: { gte: dates.startsOn } },
    select: { year: true },
  });
  if (other) throw new HttpError(409, `${other.year}학년도와 기간이 겹칩니다.`, "overlap");
}

function assertOrder(input: Dates): void {
  if (input.endsOn <= input.startsOn) throw new HttpError(400, "종료일은 시작일보다 뒤여야 합니다.", "invalid_request");
}

type LockedYear = { year: number; startsOn: Date; endsOn: Date };

/**
 * 쓰기 전에 학년도 행을 잠그고(FOR NO KEY UPDATE: 휴업일 INSERT가 거는 외래키 KEY SHARE와는 충돌하지 않는다) 읽기 전용 여부를 같은 트랜잭션에서 확인한다.
 * 읽기 전용으로 바꾸는 UPDATE가 이 쓰기 사이에 끼어들어, 읽기 전용이 된 학년도가 바뀌는 일이 없다. 휴업일 쓰기(school-closures.ts)도 함께 쓴다.
 */
export async function lockWritableYear(tx: Prisma.TransactionClient, id: string): Promise<LockedYear> {
  const rows = await tx.$queryRaw<{ year: number; starts_on: Date; ends_on: Date; read_only: boolean }[]>`
    SELECT year, starts_on, ends_on, read_only FROM school_years WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  const row = rows[0];
  if (!row) throw new HttpError(404, "학년도를 찾을 수 없습니다.");
  if (row.read_only) throw new HttpError(409, "읽기 전용 학년도입니다.", "read_only");
  return { year: row.year, startsOn: row.starts_on, endsOn: row.ends_on };
}

export async function createSchoolYear(ownerId: string, input: { year: number; startsOn: Date; endsOn: Date }): Promise<SchoolYearView> {
  assertOrder(input);
  try {
    return await db.$transaction(async (tx) => {
      await assertNoOverlap(tx, input.year, input);
      const row = await tx.schoolYear.create({ data: input });
      await record({ actorType: "teacher", actorId: ownerId, action: "school_year.create", target: row.id, meta: { year: row.year } }, tx);
      return toView(row);
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new HttpError(409, "이미 있는 학년도입니다.");
    }
    throw error;
  }
}

export async function setSchoolYearReadOnly(ownerId: string, id: string, readOnly: boolean): Promise<SchoolYearView> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.schoolYear.updateMany({ where: { id }, data: { readOnly } });
    if (count === 0) throw new HttpError(404, "학년도를 찾을 수 없습니다.");
    const row = await tx.schoolYear.findUniqueOrThrow({ where: { id } });
    await record({ actorType: "teacher", actorId: ownerId, action: "school_year.update", target: id, meta: { year: row.year, readOnly } }, tx);
    return toView(row);
  });
}

export type BudgetEffect = { remainingSchoolDays: number; todayCapUsd: number };
/** 날짜를 바꾸기 전과 뒤의 오늘 남은 수업일·AI 하루 상한. 월 예산과 학생당 횟수는 바뀌지 않는다. */
export type DatesPreview = { before: BudgetEffect; after: BudgetEffect };

/** 미리보기는 실제로 바꿔 계산한 뒤 이 값을 던져 트랜잭션을 되돌린다(예산 계산을 따로 만들지 않는다). */
class PreviewRollback {
  constructor(readonly preview: DatesPreview) {}
}

async function budgetEffect(tx: Prisma.TransactionClient, at: Date): Promise<BudgetEffect> {
  const { remainingSchoolDays, todayCapUsd } = await getBudgetSnapshot(at, tx);
  return { remainingSchoolDays, todayCapUsd };
}

/** 검사(순서·읽기 전용·다른 학년도와 겹침·휴업일) 뒤 날짜를 바꾸고 `after`가 돌려준 값을 낸다. 미리보기와 확정이 같은 검사를 거친다. */
async function withNewDates<T>(id: string, input: Dates, after: (tx: Prisma.TransactionClient, year: number, before: BudgetEffect, at: Date) => Promise<T>): Promise<T> {
  assertOrder(input);
  const at = now();
  return db.$transaction(async (tx) => {
    const { year } = await lockWritableYear(tx, id);
    await assertNoOverlap(tx, year, input);
    const outside = await tx.schoolClosure.count({ where: { schoolYearId: id, OR: [{ startsOn: { lt: input.startsOn } }, { endsOn: { gt: input.endsOn } }] } });
    if (outside > 0) throw new HttpError(409, `새 기간 밖에 휴업일이 ${outside}건 있습니다. 「휴업일 관리」에서 먼저 지워 주세요.`, "closures_outside");
    const before = await budgetEffect(tx, at);
    await tx.schoolYear.update({ where: { id }, data: input });
    return after(tx, year, before, at);
  });
}

export async function previewSchoolYearDates(id: string, input: Dates): Promise<DatesPreview> {
  try {
    return await withNewDates<never>(id, input, async (tx, _year, before, at) => {
      throw new PreviewRollback({ before, after: await budgetEffect(tx, at) });
    });
  } catch (error) {
    if (error instanceof PreviewRollback) return error.preview;
    throw error;
  }
}

export async function setSchoolYearDates(ownerId: string, id: string, input: Dates): Promise<SchoolYearView> {
  return withNewDates(id, input, async (tx, year) => {
    const meta = { year, startsOn: fromDateColumn(input.startsOn), endsOn: fromDateColumn(input.endsOn) };
    await record({ actorType: "teacher", actorId: ownerId, action: "school_year.update", target: id, meta }, tx);
    return toView(await tx.schoolYear.findUniqueOrThrow({ where: { id } }));
  });
}

/** 강좌도 휴업일도 없는 학년도만 지운다(ADR 0034): 휴업일은 외래키가 CASCADE라 남아 있으면 조용히 함께 지워지므로 먼저 지우게 한다. */
export async function deleteSchoolYear(ownerId: string, id: string): Promise<void> {
  await db.$transaction(async (tx) => {
    // FOR UPDATE는 강좌·휴업일 INSERT의 외래키 잠금과 충돌한다: 검사와 삭제 사이에 새 행이 끼어들지 못한다.
    await tx.$queryRaw`SELECT id FROM school_years WHERE id = ${id}::uuid FOR UPDATE`;
    const { year } = await lockWritableYear(tx, id);
    const [courses, closures] = await Promise.all([tx.course.count({ where: { schoolYearId: id } }), tx.schoolClosure.count({ where: { schoolYearId: id } })]);
    if (courses > 0) throw new HttpError(409, "강좌가 있는 학년도는 지울 수 없습니다.", "year_in_use");
    if (closures > 0) throw new HttpError(409, "휴업일이 있는 학년도는 지울 수 없습니다. 「휴업일 관리」에서 먼저 지워 주세요.", "year_in_use");
    await tx.schoolYear.delete({ where: { id } });
    await record({ actorType: "teacher", actorId: ownerId, action: "school_year.delete", target: id, meta: { year } }, tx);
  });
}
