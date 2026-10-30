import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";

// 학년도. 읽기는 모든 교사, 쓰기(생성·읽기 전용 전환)는 owner만이다(ADR 0014) - 호출하는 라우트가 requireOwner()를 통과한 뒤에만 쓰기를 부른다.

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

export async function createSchoolYear(ownerId: string, input: { year: number; startsOn: Date; endsOn: Date }): Promise<SchoolYearView> {
  if (input.endsOn <= input.startsOn) throw new HttpError(400, "종료일은 시작일보다 뒤여야 합니다.", "invalid_request");
  try {
    return await db.$transaction(async (tx) => {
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
