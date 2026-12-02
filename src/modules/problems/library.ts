import type { Prisma } from "@/generated/prisma/client";
import type { ProblemDifficulty } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { compareBlobIds } from "@/modules/files/refs";
import { assertWritable, loadOwnCourse, lockCourse } from "@/modules/courses/scope";
import { LIBRARY_COURSE_SELECT, toLibraryItem, type LibraryItem } from "@/modules/courses/library-origin";
import { fillImageUrls } from "./render";
import { ensureProblemRendered, RENDERABLE_SELECT } from "./render-cache";
import { lockUnit, nextSort } from "./problems";
import { guardConflict } from "./units";

// 공유 라이브러리의 소단원·문항(ADR 0014, 0018 이력 #55). 읽기는 교사라면 누구나(라우트가 requireTeacher()로 막는다): 소단원·문항은 공유 대상이고 학생 데이터가 아니다.
// 열람 기록 같은 학생 데이터는 읽지도 복사하지도 않는다. 복사는 requireTeacher(courseId)를 통과한 내 강좌로만 넣는다(loadOwnCourse가 다시 확인).
// 사본은 `copied_from_id`로 출처만 기록하고 문항은 비공개로, 소단원의 해설 공개는 모두 끈 채로 시작한다(동기화 없음).
// 그림은 복제하지 않는다: 사본의 problem_images 행이 같은 blob을 가리키면 그것이 참조 수 +1이다(ADR 0018 "blob 참조·삭제").
// 렌더 캐시(ADR 0020): 사본은 원본의 body_html·answer_html·solution_html·render_version을 그대로 쓴다. 저장된 HTML의 그림은 `/blob-ref/<uuid>` 자리표시자이고 같은 blob의 참조가
// 사본에도 함께 만들어지므로, 응답할 때 사본의 강좌·문항 주소로 바뀐다(원본 강좌 경로는 저장된 HTML에 없다).

const unitNotFound = () => new HttpError(404, "소단원을 찾을 수 없습니다.");
const problemNotFound = () => new HttpError(404, "문항을 찾을 수 없습니다.");
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");

export async function listLibraryUnits(): Promise<LibraryItem[]> {
  const rows = await db.unit.findMany({
    select: { id: true, title: true, course: { select: LIBRARY_COURSE_SELECT } },
    orderBy: [{ course: { schoolYear: { year: "desc" } } }, { courseId: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => toLibraryItem("unit", row));
}

export type LibraryProblemView = { id: string; difficulty: ProblemDifficulty; sort: number; bodyHtml: string; answerHtml: string; solutionHtml: string };
export type LibraryUnitDetail = LibraryItem & { chapter: string; section: string; problems: LibraryProblemView[] };

/** 미리보기: 문항은 정답·해설까지(교사 읽기). 그림 주소는 교사용 그림 경로이고, 학생 데이터는 싣지 않는다. */
export async function getLibraryUnit(unitId: string): Promise<LibraryUnitDetail> {
  const unit = await db.unit.findUnique({ where: { id: unitId }, select: { id: true, title: true, chapter: true, section: true, course: { select: LIBRARY_COURSE_SELECT } } });
  if (!unit) throw unitNotFound();
  const rows = await db.problem.findMany({
    where: { unitId },
    select: { ...RENDERABLE_SELECT, difficulty: true, sort: true },
    orderBy: [{ difficulty: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  const problems: LibraryProblemView[] = [];
  for (const row of rows) {
    const htmls = await ensureProblemRendered(row); // 순차: 캐시가 없는 행이 많아도 풀 대기열을 한꺼번에 채우지 않는다
    const urlOf = (blobId: string) => `/api/admin/problems/${row.id}/images/${blobId}`;
    problems.push({
      id: row.id,
      difficulty: row.difficulty,
      sort: row.sort,
      bodyHtml: fillImageUrls(htmls.bodyHtml, urlOf),
      answerHtml: fillImageUrls(htmls.answerHtml, urlOf),
      solutionHtml: fillImageUrls(htmls.solutionHtml, urlOf),
    });
  }
  return { ...toLibraryItem("unit", unit), chapter: unit.chapter, section: unit.section, problems };
}

// ---- 복사 ----

const COPY_SELECT = {
  id: true,
  difficulty: true,
  sort: true,
  bodyMd: true,
  answerMd: true,
  solutionMd: true,
  bodyHtml: true,
  answerHtml: true,
  solutionHtml: true,
  renderVersion: true,
  images: { select: { field: true, blobId: true } },
} satisfies Prisma.ProblemSelect;
type CopyRow = Prisma.ProblemGetPayload<{ select: typeof COPY_SELECT }>;

/** 사본의 문항 행. 출처 기록과 비공개(published 기본값)를 더하고 원문·렌더 결과는 그대로 옮긴다. */
const problemData = (row: CopyRow, id: string, unitId: string, sort: number): Prisma.ProblemCreateManyInput => ({
  id,
  unitId,
  copiedFromId: row.id,
  sort,
  difficulty: row.difficulty,
  bodyMd: row.bodyMd,
  answerMd: row.answerMd,
  solutionMd: row.solutionMd,
  bodyHtml: row.bodyHtml,
  answerHtml: row.answerHtml,
  solutionHtml: row.solutionHtml,
  renderVersion: row.renderVersion,
});

/**
 * 사본의 그림 참조 행. blob id 순서로 넣는다: 해제 절차(releaseBlob)가 blob을 id 순서로 잠그므로 같은 순서로 참조를 걸어야 둘이 서로를 기다리며 교착하지 않는다.
 * 읽는 사이 원본 그림이 지워져 blob이 사라졌으면 FK가 막아(P2003) 통째로 되돌리고 409다(guardConflict).
 */
const imageData = (rows: { id: string; row: CopyRow }[]): Prisma.ProblemImageCreateManyInput[] =>
  rows
    .flatMap(({ id, row }) => row.images.map((image) => ({ problemId: id, field: image.field, blobId: image.blobId })))
    .sort((a, b) => compareBlobIds(a.blobId, b.blobId));

/** 원본 문항 행을 공유로 잠근다(소단원·문항 쓰기가 같은 행을 FOR UPDATE로 잠그므로 본문과 그림 참조가 어긋난 채 읽히지 않는다). 소단원 → 문항 → blob 잠금 순서를 지킨다. */
async function shareLockProblems(tx: Prisma.TransactionClient, where: { unitId: string } | { problemId: string } | { problemIds: string[] }): Promise<void> {
  if ("unitId" in where) await tx.$queryRaw`SELECT id FROM problems WHERE unit_id = ${where.unitId}::uuid ORDER BY id FOR SHARE`;
  else if ("problemIds" in where) await tx.$queryRaw`SELECT id FROM problems WHERE id = ANY(${where.problemIds}::uuid[]) ORDER BY id FOR SHARE`;
  else await tx.$queryRaw`SELECT id FROM problems WHERE id = ${where.problemId}::uuid FOR SHARE`;
}

/**
 * 소단원과 소속 문항을 모두 내 강좌로 복사한다. 소단원은 강좌의 맨 끝 순서로 붙고, 문항은 원본의 난이도·순서를 그대로 둔다. 읽기 전용 학년도의 강좌면 409. 원본이 없으면 404.
 */
export async function copyUnit(teacherId: string, courseId: string, sourceId: string): Promise<{ id: string; problems: number }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockCourse(tx, courseId); // 같은 강좌의 소단원 추가·순서 변경과 줄을 선다
      const source = await tx.unit.findUnique({ where: { id: sourceId }, select: { chapter: true, section: true, title: true } });
      if (!source) throw unitNotFound();
      await shareLockProblems(tx, { unitId: sourceId });
      const problems = await tx.problem.findMany({ where: { unitId: sourceId }, select: COPY_SELECT, orderBy: [{ difficulty: "asc" }, { sort: "asc" }, { id: "asc" }] });
      const last = await tx.unit.aggregate({ where: { courseId }, _max: { sort: true } });
      const unit = await tx.unit.create({ data: { courseId, copiedFromId: sourceId, ...source, sort: (last._max.sort ?? 0) + 1 }, select: { id: true } }); // 해설 공개는 기본값(모두 꺼짐)
      const copies = problems.map((row) => ({ id: crypto.randomUUID(), row }));
      await tx.problem.createMany({ data: copies.map(({ id, row }) => problemData(row, id, unit.id, row.sort)) });
      await tx.problemImage.createMany({ data: imageData(copies) });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "library.copy", target: unit.id, meta: { kind: "unit", sourceId, problems: problems.length } }, tx);
      return { id: unit.id, problems: problems.length };
    }),
  );
}

/**
 * 문항 하나를 내 강좌의 소단원(targetUnitId)으로 복사한다. 대상 소단원이 내 강좌 `courseId`의 것이 아니면(남의 소단원·내 다른 강좌의 소단원·없는 id) 403이다.
 * 읽기 전용 학년도의 강좌면 409, 원본 문항이 없으면 404. 사본은 그 난이도 묶음의 맨 끝 순서로 붙는다.
 */
export async function copyProblem(teacherId: string, courseId: string, sourceId: string, targetUnitId: string): Promise<{ id: string; unitId: string }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const ownUnit = (client: Pick<Prisma.TransactionClient, "unit">) =>
    client.unit.findFirst({ where: { id: targetUnitId, courseId, course: { teacherId } }, select: { id: true } });
  if (!(await ownUnit(db))) throw forbidden();
  return guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, targetUnitId); // 같은 소단원의 문항 추가·순서 변경과 줄을 선다(소단원 → 문항 순서)
      if (!(await ownUnit(tx))) throw forbidden(); // 잠그기 전에 지워졌다
      await shareLockProblems(tx, { problemId: sourceId });
      const source = await tx.problem.findUnique({ where: { id: sourceId }, select: COPY_SELECT });
      if (!source) throw problemNotFound();
      const id = crypto.randomUUID();
      await tx.problem.create({ data: problemData(source, id, targetUnitId, await nextSort(tx, targetUnitId, source.difficulty)) });
      await tx.problemImage.createMany({ data: imageData([{ id, row: source }]) });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "library.copy", target: id, meta: { kind: "problem", sourceId, unitId: targetUnitId } }, tx);
      return { id, unitId: targetUnitId };
    }),
  );
}

/**
 * 템플릿 복사에 딸린 지정 문항(사용자 결정 T, ADR 0022)을 내 강좌로 복사한다. `sourceCourseId` 강좌의 문항만 복사하고(그 밖의 id·지워진 id는 건너뛴다),
 * 원본 문항이 속한 소단원마다 내 강좌에 새 소단원 하나(chapter·section·title 같게, `copied_from_id`, 해설 공개 꺼짐, 강좌의 맨 끝 순서)를 만들어 그 문항만 담는다.
 * 문항은 비공개로 시작하고 같은 id는 한 번만 복사한다. 원문·렌더 결과·그림 참조는 문항 복사와 같다. 호출자가 한 트랜잭션 안에서 lockCourse(내 강좌)를 건 뒤 부른다.
 * 돌려주는 값은 원본 문항 id → 사본 문항 id.
 */
export async function copyProblemsToNewUnits(tx: Prisma.TransactionClient, courseId: string, sourceCourseId: string, problemIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(problemIds)];
  if (ids.length === 0) return new Map();
  await shareLockProblems(tx, { problemIds: ids });
  const rows = await tx.problem.findMany({
    where: { id: { in: ids }, unit: { courseId: sourceCourseId } },
    select: { ...COPY_SELECT, unit: { select: { id: true, chapter: true, section: true, title: true, sort: true } } },
    orderBy: [{ unit: { sort: "asc" } }, { unitId: "asc" }, { difficulty: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  const last = await tx.unit.aggregate({ where: { courseId }, _max: { sort: true } });
  let unitSort = last._max.sort ?? 0;
  const unitOf = new Map<string, string>(); // 원본 소단원 id → 사본 소단원 id
  const counters = new Map<string, number>(); // `${사본 소단원}:${난이도}` → 마지막 순서
  const copies: { id: string; row: CopyRow }[] = [];
  const data: Prisma.ProblemCreateManyInput[] = [];
  for (const row of rows) {
    let unitId = unitOf.get(row.unit.id);
    if (!unitId) {
      const { chapter, section, title } = row.unit;
      unitId = (await tx.unit.create({ data: { courseId, copiedFromId: row.unit.id, chapter, section, title, sort: ++unitSort }, select: { id: true } })).id;
      unitOf.set(row.unit.id, unitId);
    }
    const counter = `${unitId}:${row.difficulty}`;
    const sort = (counters.get(counter) ?? 0) + 1;
    counters.set(counter, sort);
    const id = crypto.randomUUID();
    copies.push({ id, row });
    data.push(problemData(row, id, unitId, sort));
  }
  await tx.problem.createMany({ data });
  await tx.problemImage.createMany({ data: imageData(copies) });
  return new Map(copies.map(({ id, row }) => [row.id, id]));
}
