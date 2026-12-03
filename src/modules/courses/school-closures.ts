import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { fromDateColumn } from "@/lib/time";
import { record } from "@/modules/audit";
import { dateField, invalid, onlyKeys, textField } from "./input";

// 휴업일 기간(ADR 0024 1·4절). owner만 읽고 쓴다(호출하는 라우트가 requireOwner()를 통과한 뒤에만 부른다). 읽기 전용 학년도의 쓰기는 409 read_only.
// 기간이 겹쳐도 합집합이라 거부하지 않는다. 학년도 밖의 날짜는 DB가 막지 못하므로(교차 표 검사) 여기서 400으로 거부한다.

export const CLOSURE_TITLE_MAX = 60;

export type ClosureView = { id: string; startsOn: string; endsOn: string; title: string };
export type ClosureInput = { startsOn: Date; endsOn: Date; title: string };

const toView = (row: { id: string; startsOn: Date; endsOn: Date; title: string }): ClosureView => ({ id: row.id, startsOn: fromDateColumn(row.startsOn), endsOn: fromDateColumn(row.endsOn), title: row.title });
const notFound = () => new HttpError(404, "학년도를 찾을 수 없습니다.");

/** 본문 `{startsOn, endsOn, title}`. 날짜는 YYYY-MM-DD, 시작 ≤ 끝, 이름 1~60자. */
export function parseClosure(body: Record<string, unknown>): ClosureInput {
  onlyKeys(body, ["startsOn", "endsOn", "title"]);
  const startsOn = dateField(body, "startsOn", "시작일");
  const endsOn = dateField(body, "endsOn", "종료일");
  if (endsOn < startsOn) throw invalid("종료일은 시작일과 같거나 뒤여야 합니다.");
  return { startsOn, endsOn, title: textField(body, "title", "이름", CLOSURE_TITLE_MAX) };
}

export async function listClosures(schoolYearId: string): Promise<{ schoolYear: { id: string; year: number; startsOn: string; endsOn: string; readOnly: boolean }; closures: ClosureView[] }> {
  const year = await db.schoolYear.findUnique({
    where: { id: schoolYearId },
    select: { id: true, year: true, startsOn: true, endsOn: true, readOnly: true, closures: { orderBy: [{ startsOn: "asc" }, { endsOn: "asc" }, { id: "asc" }], select: { id: true, startsOn: true, endsOn: true, title: true } } },
  });
  if (!year) throw notFound();
  return { schoolYear: { id: year.id, year: year.year, startsOn: fromDateColumn(year.startsOn), endsOn: fromDateColumn(year.endsOn), readOnly: year.readOnly }, closures: year.closures.map(toView) };
}

export async function addClosure(ownerId: string, schoolYearId: string, input: ClosureInput): Promise<ClosureView> {
  return db.$transaction(async (tx) => {
    const year = await tx.schoolYear.findUnique({ where: { id: schoolYearId }, select: { year: true, startsOn: true, endsOn: true, readOnly: true } });
    if (!year) throw notFound();
    if (year.readOnly) throw new HttpError(409, "읽기 전용 학년도입니다.", "read_only");
    if (input.startsOn < year.startsOn || input.endsOn > year.endsOn) {
      throw invalid(`휴업일은 학년도(${fromDateColumn(year.startsOn)}~${fromDateColumn(year.endsOn)}) 안이어야 합니다.`);
    }
    const row = await tx.schoolClosure.create({ data: { schoolYearId, ...input }, select: { id: true, startsOn: true, endsOn: true, title: true } });
    await record({ actorType: "teacher", actorId: ownerId, action: "school_closure.create", target: row.id, meta: { year: year.year, startsOn: fromDateColumn(row.startsOn), endsOn: fromDateColumn(row.endsOn) } }, tx);
    return toView(row);
  });
}

/** 그 학년도의 휴업일만 지운다. 다른 학년도의 id거나 없으면 404. */
export async function removeClosure(ownerId: string, schoolYearId: string, closureId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const year = await tx.schoolYear.findUnique({ where: { id: schoolYearId }, select: { year: true, readOnly: true } });
    if (!year) throw notFound();
    if (year.readOnly) throw new HttpError(409, "읽기 전용 학년도입니다.", "read_only");
    const { count } = await tx.schoolClosure.deleteMany({ where: { id: closureId, schoolYearId } });
    if (count === 0) throw new HttpError(404, "휴업일을 찾을 수 없습니다.");
    await record({ actorType: "teacher", actorId: ownerId, action: "school_closure.delete", target: closureId, meta: { year: year.year } }, tx);
  });
}
