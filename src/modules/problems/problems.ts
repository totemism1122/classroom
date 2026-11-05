import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import type { ProblemDifficulty, ProblemImageField } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { findBlobReferenceableBy, releaseBlob, type ReleasedBlob } from "@/modules/files/refs";
import { removeStored } from "@/modules/files/storage";
import { IMAGE_MIMES } from "./images";
import { fillImageUrls, RENDER_VERSION } from "./render";
import { analyzeField, renderForRead } from "./render-cache";
import { conflict, findOwnUnit, guardConflict } from "./units";

// 문항 서비스(ADR 0018). 문항은 소단원을 통해 강좌에 속한다(problems.unit_id → units.course_id). 교사 함수의 조회 조건은 `unit: { courseId, course: { teacherId } }`.
// 내 강좌 경로에 남의 소단원·문항 id를 넣으면 404, 남의 강좌 id는 가드와 loadOwnCourse가 403이다.
// 쓰기는 모두 소단원 행을 먼저 잠그고(순서 변경·추가와 직렬화) 문항 행을 FOR UPDATE로 잠근 뒤 problem_images를 다시 계산한다.
// 학생 함수는 강좌 소속 + 공개(published) 조건만 건다(문항은 공유 라이브러리 자료이고 학생 개인 데이터가 아니다).
// 렌더(ADR 0020): 마크다운은 **저장할 때** worker 풀에서 렌더해 body_html·answer_html·solution_html에 함께 저장한다(트랜잭션 밖에서 먼저 렌더하고, 트랜잭션 안에서는 결과만 쓴다).
// 읽기는 저장된 HTML의 그림 자리표시자를 이 응답의 주소로 바꿀 뿐 렌더하지 않는다. render_version이 현재 버전이 아닌 행(마이그레이션 전·렌더러 규칙 변경 뒤)만 읽을 때 한 번 채운다.

const FIELDS = ["body", "answer", "solution"] as const satisfies readonly ProblemImageField[];
type MarkdownFields = Record<ProblemImageField, string>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const problemNotFound = () => new HttpError(404, "문항을 찾을 수 없습니다.");
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");
const badImage = () => new HttpError(400, "참조할 수 없는 그림이 있습니다. 그림을 다시 올려 주세요.", "invalid_image");
const FIELD_LABEL: Record<ProblemImageField, string> = { body: "문항 본문", answer: "정답", solution: "해설" };

// ---- 렌더 ----

type ImageRef = { field: ProblemImageField; blobId: string };
type Htmls = { bodyHtml: string; answerHtml: string; solutionHtml: string };

/** 세 필드를 분석한다(저장·미리보기): 비용 상한 위반·시간 초과는 400이고 여러 필드가 걸리면 필드 순서대로 먼저 나온 것을 던진다. 트랜잭션 밖에서 부른다. */
async function analyzeFields(md: MarkdownFields): Promise<{ images: ImageRef[]; htmls: Htmls }> {
  const settled = await Promise.allSettled(FIELDS.map((field) => analyzeField(md[field], "referenced", FIELD_LABEL[field])));
  const results = settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  return {
    images: FIELDS.flatMap((field, i) => results[i].refs.map((blobId) => ({ field, blobId }))),
    htmls: { bodyHtml: results[0].html, answerHtml: results[1].html, solutionHtml: results[2].html },
  };
}

const htmlColumns = (htmls: Htmls) => ({ ...htmls, renderVersion: RENDER_VERSION });

export const RENDERABLE_SELECT = {
  id: true,
  bodyMd: true,
  answerMd: true,
  solutionMd: true,
  bodyHtml: true,
  answerHtml: true,
  solutionHtml: true,
  renderVersion: true,
  images: { select: { field: true, blobId: true } },
} satisfies Prisma.ProblemSelect;

type RenderableRow = Prisma.ProblemGetPayload<{ select: typeof RENDERABLE_SELECT }>;

/**
 * 캐시가 없는 행(render_version이 현재가 아님)을 렌더해 같은 행에 되쓴다. 마크다운이 읽은 값 그대로일 때만 쓴다(그 사이 저장됐으면 건드리지 않는다).
 * 그림은 이 행의 problem_images에 등록된 것만 남긴다. 시간 초과는 원문 폴백(풀이 돌려주고 그 폴백도 되써서 같은 렌더를 반복하지 않는다), 대기열 초과는 503.
 * 현재 버전인 행은 그대로 돌려준다. 백필(render-backfill.ts)과 읽기 경로가 함께 쓴다.
 */
export async function ensureRendered(row: RenderableRow): Promise<Htmls> {
  if (row.renderVersion === RENDER_VERSION) return { bodyHtml: row.bodyHtml, answerHtml: row.answerHtml, solutionHtml: row.solutionHtml };
  const md = markdownOf(row);
  const [bodyHtml, answerHtml, solutionHtml] = await Promise.all(
    FIELDS.map((field) =>
      renderForRead(
        md[field],
        row.images.filter((image) => image.field === field).map((image) => image.blobId),
      ),
    ),
  );
  const htmls = { bodyHtml, answerHtml, solutionHtml };
  await db.problem.updateMany({
    where: { id: row.id, bodyMd: row.bodyMd, answerMd: row.answerMd, solutionMd: row.solutionMd, renderVersion: { not: RENDER_VERSION } },
    data: htmlColumns(htmls),
  });
  return htmls;
}

/** 캐시가 없는 행 하나의 HTML을 채운다(학생 읽기용: 평소에는 마크다운을 읽지 않고, 이 때만 읽는다). */
async function renderStale(id: string): Promise<Htmls> {
  const row = await db.problem.findUnique({ where: { id }, select: RENDERABLE_SELECT });
  if (!row) throw problemNotFound(); // 그 사이 지워졌다
  return ensureRendered(row);
}

const unitSolutionVisible = (unit: { solutionVisibleLow: boolean; solutionVisibleMid: boolean; solutionVisibleHigh: boolean }, difficulty: ProblemDifficulty) =>
  difficulty === "low" ? unit.solutionVisibleLow : difficulty === "mid" ? unit.solutionVisibleMid : unit.solutionVisibleHigh;

// ---- 교사 ----

const TEACHER_SELECT = {
  id: true,
  unitId: true,
  difficulty: true,
  sort: true,
  published: true,
  bodyMd: true,
  answerMd: true,
  solutionMd: true,
  bodyHtml: true,
  answerHtml: true,
  solutionHtml: true,
  renderVersion: true,
  images: { select: { field: true, blobId: true } },
} satisfies Prisma.ProblemSelect;

type TeacherRow = Prisma.ProblemGetPayload<{ select: typeof TEACHER_SELECT }>;

export type TeacherProblemView = {
  id: string;
  unitId: string;
  difficulty: ProblemDifficulty;
  sort: number;
  published: boolean;
  bodyMd: string;
  answerMd: string;
  solutionMd: string;
  /** 저장해 둔 렌더 결과의 그림 자리표시자를 교사용 그림 주소로 바꾼 것(교사는 정답·해설도 모두 본다) */
  bodyHtml: string;
  answerHtml: string;
  solutionHtml: string;
};

async function toTeacherView(row: TeacherRow): Promise<TeacherProblemView> {
  const urlOf = (blobId: string) => `/api/admin/problems/${row.id}/images/${blobId}`;
  const htmls = await ensureRendered(row);
  return {
    id: row.id,
    unitId: row.unitId,
    difficulty: row.difficulty,
    sort: row.sort,
    published: row.published,
    bodyMd: row.bodyMd,
    answerMd: row.answerMd,
    solutionMd: row.solutionMd,
    bodyHtml: fillImageUrls(htmls.bodyHtml, urlOf),
    answerHtml: fillImageUrls(htmls.answerHtml, urlOf),
    solutionHtml: fillImageUrls(htmls.solutionHtml, urlOf),
  };
}

type Tx = Prisma.TransactionClient;

/** 소단원 행 잠금: 같은 소단원의 문항 추가·이동·순서 변경이 한 줄로 선다. 모든 문항 쓰기가 가장 먼저 부른다(잠금 순서: 소단원 → 문항 → blob). */
async function lockUnit(tx: Tx, courseId: string, unitId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM units WHERE id = ${unitId}::uuid AND course_id = ${courseId}::uuid FOR NO KEY UPDATE`; // 강좌 조건: 남의 소단원은 잠그지도 않는다(소유 확인은 바로 뒤 findOwnUnit)
}

/** 문항 행 잠금. 이 소단원의 문항이 아니면 404. */
async function lockProblem(tx: Tx, unitId: string, problemId: string): Promise<void> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM problems WHERE id = ${problemId}::uuid AND unit_id = ${unitId}::uuid FOR UPDATE`;
  if (rows.length === 0) throw problemNotFound();
}

async function nextSort(tx: Tx, unitId: string, difficulty: ProblemDifficulty): Promise<number> {
  const last = await tx.problem.aggregate({ where: { unitId, difficulty }, _max: { sort: true } });
  return (last._max.sort ?? 0) + 1;
}

/** 참조하려는 blob이 모두 있고 png·jpeg·webp이며 내가 올렸거나 이미 참조 중인 것이어야 한다. 하나라도 어기면 400. 저장과 미리보기가 같은 조건을 쓴다. */
async function assertReferenceable(client: Pick<PrismaClient, "fileBlob" | "materialFile" | "problemImage">, teacherId: string, images: ImageRef[]): Promise<void> {
  for (const blobId of new Set(images.map((image) => image.blobId))) {
    const blob = await findBlobReferenceableBy(client, teacherId, blobId, "own-or-referenced");
    if (!blob || !IMAGE_MIMES.has(blob.mime)) throw badImage();
  }
}

/**
 * problem_images를 마크다운 본문의 참조(wanted: 저장 전에 트랜잭션 밖에서 분석한 결과)로 다시 계산해 차이만 반영한다(ADR 0018 1절). 문항 행을 FOR UPDATE로 잠근 뒤 부른다.
 * 새로 참조하는 blob은 ① 있고 ② png·jpeg·webp이고 ③ 내가 올렸거나 이미 참조 중이어야 하며 하나라도 어기면 400이다.
 * 빠진 참조는 지우고 해제 절차(releaseBlob)를 밟는다. 새 참조를 먼저 넣고 빠진 참조를 지우므로, 같은 그림이 본문에서 해설로 옮겨 가도 blob은 지워지지 않는다.
 * 돌려주는 키의 실제 파일은 트랜잭션이 커밋된 뒤에 지운다.
 */
async function syncImages(tx: Tx, teacherId: string, problemId: string, wanted: ImageRef[]): Promise<ReleasedBlob[]> {
  const existing = await tx.problemImage.findMany({ where: { problemId }, select: { field: true, blobId: true } });
  const keyOf = (image: ImageRef) => `${image.field}:${image.blobId}`;
  const have = new Set(existing.map(keyOf));
  const want = new Set(wanted.map(keyOf));
  const toAdd = wanted.filter((image) => !have.has(keyOf(image)));
  const toRemove = existing.filter((image) => !want.has(keyOf(image)));

  await assertReferenceable(tx, teacherId, toAdd);
  if (toAdd.length > 0) await tx.problemImage.createMany({ data: toAdd.map((image) => ({ problemId, ...image })) });

  const released: ReleasedBlob[] = [];
  if (toRemove.length > 0) {
    await tx.problemImage.deleteMany({ where: { problemId, OR: toRemove.map((image) => ({ field: image.field, blobId: image.blobId })) } });
    for (const blobId of new Set(toRemove.map((image) => image.blobId))) released.push(...(await releaseBlob(tx, blobId)));
  }
  return released;
}

const markdownOf = (row: { bodyMd: string; answerMd: string; solutionMd: string }): MarkdownFields => ({ body: row.bodyMd, answer: row.answerMd, solution: row.solutionMd });

async function loadTeacherProblem(teacherId: string, courseId: string, unitId: string, problemId: string): Promise<TeacherRow> {
  const row = await db.problem.findFirst({ where: { id: problemId, unitId, unit: { courseId, course: { teacherId } } }, select: TEACHER_SELECT });
  if (!row) throw problemNotFound();
  return row;
}

export async function listProblems(teacherId: string, courseId: string, unitId: string): Promise<TeacherProblemView[]> {
  await loadOwnCourse(teacherId, courseId);
  await findOwnUnit(db, teacherId, courseId, unitId);
  const rows = await db.problem.findMany({
    where: { unitId, unit: { courseId, course: { teacherId } } },
    select: TEACHER_SELECT,
    orderBy: [{ difficulty: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  const views: TeacherProblemView[] = [];
  for (const row of rows) views.push(await toTeacherView(row)); // 순차: 캐시가 없는 행이 많아도 풀 대기열을 한꺼번에 채우지 않는다
  return views;
}

/** 편집기 화면이 여는 문항 한 개(렌더 결과 포함). 내 강좌의 그 소단원 문항이 아니면 404. */
export async function getProblem(teacherId: string, courseId: string, unitId: string, problemId: string): Promise<TeacherProblemView> {
  await loadOwnCourse(teacherId, courseId);
  return toTeacherView(await loadTeacherProblem(teacherId, courseId, unitId, problemId));
}

/** 소단원 화면의 문항 목록 한 줄. 렌더하지 않는다(문항 수십 개의 마크다운·수식 렌더를 목록 한 번에 치르지 않는다). */
export type ProblemSummary = { id: string; difficulty: ProblemDifficulty; sort: number; published: boolean; excerpt: string };

const EXCERPT_CHARS = 80;
/** 정규식을 돌리기 전에 앞부분만 쓴다(20,000자 본문 수십 개에 정규식을 매번 돌리지 않는다) */
const EXCERPT_SOURCE_CHARS = 1_000;

/** 본문 앞부분을 한 줄 글로: 그림 문법은 "[그림]"으로, 줄바꿈·연속 공백은 공백 하나로 줄인다. 화면은 글자로만 보여 준다(HTML이 아니다). */
function excerptOf(bodyMd: string): string {
  const text = bodyMd.slice(0, EXCERPT_SOURCE_CHARS).replace(/!\[[^\]]*\]\([^)]*\)/g, "[그림]").replace(/\s+/g, " ").trim();
  const chars = [...text];
  return chars.length > EXCERPT_CHARS ? `${chars.slice(0, EXCERPT_CHARS).join("")}…` : text;
}

export async function listProblemSummaries(teacherId: string, courseId: string, unitId: string): Promise<ProblemSummary[]> {
  await loadOwnCourse(teacherId, courseId);
  await findOwnUnit(db, teacherId, courseId, unitId);
  const rows = await db.problem.findMany({
    where: { unitId, unit: { courseId, course: { teacherId } } },
    select: { id: true, difficulty: true, sort: true, published: true, bodyMd: true },
    orderBy: [{ difficulty: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  return rows.map((row) => ({ id: row.id, difficulty: row.difficulty, sort: row.sort, published: row.published, excerpt: excerptOf(row.bodyMd) }));
}

/** 미리보기를 처리 중인 교사(프로세스 메모리: 앱은 한 프로세스다) */
const previewing = new Set<string>();

export type ProblemPreview = { bodyHtml: string; answerHtml: string; solutionHtml: string };

/** 미리보기 그림 주소: 저장하지 않은 그림도 보이도록 문항이 아니라 blob 단위로 읽는다(ADR 0018 2절, 이력 #52). */
const previewImageUrl = (courseId: string, blobId: string) => `/api/admin/courses/${courseId}/problem-images?blob=${blobId}`;

/**
 * 저장하지 않고 렌더만 한다(편집기 미리보기). 저장과 같은 분석(analyzeFields: 같은 상한 검사·같은 worker 풀·같은 시간 제한)과 같은 그림 조건(assertReferenceable)을 거치므로
 * 저장이 400일 글은 미리보기도 400이다. DB는 읽기만 한다.
 * 교사당 동시에 1건만 처리한다(넘으면 429): 앞 요청이 끝나기 전의 요청이 풀 대기열을 채워 다른 교사의 저장을 막지 않게 한다(ADR 0018 이력 #52, 렌더는 풀에서 한다: ADR 0020).
 */
export async function previewProblem(teacherId: string, courseId: string, md: MarkdownFields): Promise<ProblemPreview> {
  if (previewing.has(teacherId)) throw new HttpError(429, "미리보기를 만드는 중입니다. 잠시 뒤 다시 시도해 주세요.", "preview_busy", { "Retry-After": "1" });
  previewing.add(teacherId);
  try {
    await loadOwnCourse(teacherId, courseId);
    const { images, htmls } = await analyzeFields(md);
    await assertReferenceable(db, teacherId, images);
    const urlOf = (blobId: string) => previewImageUrl(courseId, blobId);
    return { bodyHtml: fillImageUrls(htmls.bodyHtml, urlOf), answerHtml: fillImageUrls(htmls.answerHtml, urlOf), solutionHtml: fillImageUrls(htmls.solutionHtml, urlOf) };
  } finally {
    previewing.delete(teacherId); // 성공·오류 어느 쪽이든 푼다
  }
}

export type ProblemInput = { difficulty: ProblemDifficulty; bodyMd: string; answerMd: string; solutionMd: string; published: boolean };
export type ProblemPatch = Partial<ProblemInput>;

export async function createProblem(teacherId: string, courseId: string, unitId: string, input: ProblemInput): Promise<TeacherProblemView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await findOwnUnit(db, teacherId, courseId, unitId); // 남의 소단원은 분석(풀 사용)보다 먼저 404
  const { images, htmls } = await analyzeFields(markdownOf(input)); // 트랜잭션 밖: 풀을 기다리는 동안 잠금을 쥐지 않는다
  const id = await guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, unitId);
      await findOwnUnit(tx, teacherId, courseId, unitId);
      const created = await tx.problem.create({ data: { unitId, ...input, ...htmlColumns(htmls), sort: await nextSort(tx, unitId, input.difficulty) }, select: { id: true } });
      await syncImages(tx, teacherId, created.id, images); // 새 문항이라 지워지는 참조는 없다
      return created.id;
    }),
  );
  return toTeacherView(await loadTeacherProblem(teacherId, courseId, unitId, id));
}

/**
 * 수정. 난이도를 바꾸면 새 난이도 묶음의 맨 끝으로 간다. 마크다운이 바뀌면 세 필드를 다시 분석해(트랜잭션 밖) 렌더 결과를 함께 쓰고 그림 참조를 다시 계산한다.
 * 분석은 잠금 전에 읽은 값(base)에 patch를 얹은 글로 하므로, 잠금 뒤에 patch에 없는 필드의 마크다운이 base와 달라졌다면(그 사이 다른 요청이 저장) 409다.
 */
export async function updateProblem(teacherId: string, courseId: string, unitId: string, problemId: string, patch: ProblemPatch): Promise<TeacherProblemView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await findOwnUnit(db, teacherId, courseId, unitId);
  const base = await db.problem.findFirst({ where: { id: problemId, unitId, unit: { courseId, course: { teacherId } } }, select: { bodyMd: true, answerMd: true, solutionMd: true } });
  if (!base) throw problemNotFound();
  const markdownChanged = patch.bodyMd !== undefined || patch.answerMd !== undefined || patch.solutionMd !== undefined;
  const analyzed = markdownChanged ? await analyzeFields(markdownOf({ ...base, ...patch })) : null;
  const released = await guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, unitId);
      await findOwnUnit(tx, teacherId, courseId, unitId);
      await lockProblem(tx, unitId, problemId);
      const current = await tx.problem.findUniqueOrThrow({ where: { id: problemId }, select: { difficulty: true, bodyMd: true, answerMd: true, solutionMd: true } });
      if ((patch.bodyMd === undefined && current.bodyMd !== base.bodyMd) || (patch.answerMd === undefined && current.answerMd !== base.answerMd) || (patch.solutionMd === undefined && current.solutionMd !== base.solutionMd)) {
        throw conflict(); // 그 사이 다른 요청이 patch에 없는 필드를 바꿨다: 분석한 글이 현재 글이 아니다
      }
      const data: Prisma.ProblemUpdateInput = { ...patch, ...(analyzed ? htmlColumns(analyzed.htmls) : {}) };
      if (patch.difficulty !== undefined && patch.difficulty !== current.difficulty) data.sort = await nextSort(tx, unitId, patch.difficulty);
      await tx.problem.update({ where: { id: problemId }, data });
      return analyzed ? syncImages(tx, teacherId, problemId, analyzed.images) : [];
    }),
  );
  await removeStored(released.flatMap((blob) => [blob.storageKey, blob.previewKey]));
  return toTeacherView(await loadTeacherProblem(teacherId, courseId, unitId, problemId));
}

/**
 * 삭제. 열람 기록(problem_views)과 그림 참조(problem_images)는 FK CASCADE로 함께 지워지고, 그 그림의 blob은 해제 절차를 밟는다.
 * audit에는 문항 id와 지운 열람 기록 수만 남긴다(번호·이름은 남기지 않는다, ADR 0018 1절).
 */
export async function deleteProblem(teacherId: string, courseId: string, unitId: string, problemId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const released = await guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, unitId);
      await findOwnUnit(tx, teacherId, courseId, unitId);
      await lockProblem(tx, unitId, problemId);
      const images = await tx.problemImage.findMany({ where: { problemId }, select: { blobId: true } });
      const deletedViews = await tx.problemView.count({ where: { problemId, problem: { unit: { course: { teacherId } } } } });
      await tx.problem.delete({ where: { id: problemId } });
      const keys: ReleasedBlob[] = [];
      for (const blobId of new Set(images.map((image) => image.blobId))) keys.push(...(await releaseBlob(tx, blobId)));
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "problem.delete", target: problemId, meta: { deletedViews } }, tx);
      return keys;
    }),
  );
  await removeStored(released.flatMap((blob) => [blob.storageKey, blob.previewKey]));
}

/** 순서 변경: 한 난이도 묶음의 모든 문항 id를 새 순서로 보낸다. 빠졌거나 모르는 id가 있으면(그 사이 추가·삭제·이동) 409. */
export async function reorderProblems(teacherId: string, courseId: string, unitId: string, difficulty: ProblemDifficulty, ids: string[]): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await guardConflict(() =>
    db.$transaction(async (tx) => {
      await lockUnit(tx, courseId, unitId);
      await findOwnUnit(tx, teacherId, courseId, unitId);
      const current = await tx.problem.findMany({ where: { unitId, difficulty }, select: { id: true } });
      if (current.length !== ids.length || !current.every((row) => ids.includes(row.id))) throw conflict();
      for (const [index, id] of ids.entries()) await tx.problem.update({ where: { id }, data: { sort: index + 1 } });
    }),
  );
}

// ---- 학생 ----

export type StudentProblemView = { id: string; difficulty: ProblemDifficulty; sort: number; bodyHtml: string };

/** 내 강좌 소단원의 공개 문항 본문만(정답·해설은 answer 경로). 이 강좌의 소단원이 아니면 403. 저장해 둔 HTML을 읽을 뿐 렌더하지 않는다(캐시가 없는 행만 예외, ADR 0020 6절). */
export async function listStudentProblems(courseId: string, unitId: string, difficulty?: ProblemDifficulty): Promise<StudentProblemView[]> {
  if (!UUID.test(unitId)) throw forbidden();
  if (!(await db.unit.findFirst({ where: { id: unitId, courseId }, select: { id: true } }))) throw forbidden();
  const rows = await db.problem.findMany({
    where: { unitId, published: true, unit: { courseId }, ...(difficulty ? { difficulty } : {}) },
    select: { id: true, difficulty: true, sort: true, bodyHtml: true, renderVersion: true },
    orderBy: [{ difficulty: "asc" }, { sort: "asc" }, { id: "asc" }],
  });
  const views: StudentProblemView[] = [];
  for (const row of rows) {
    const bodyHtml = row.renderVersion === RENDER_VERSION ? row.bodyHtml : (await renderStale(row.id)).bodyHtml;
    views.push({ id: row.id, difficulty: row.difficulty, sort: row.sort, bodyHtml: fillImageUrls(bodyHtml, (blobId) => `/api/courses/${courseId}/problems/${row.id}/images/${blobId}`) });
  }
  return views;
}

export type StudentAnswerView = { answerHtml: string; solutionHtml?: string };

/**
 * "확인": 저장해 둔 정답 HTML을 준다. 해설은 그 소단원의 solution_visible_<난이도>가 true일 때만 응답에 **필드째** 넣는다
 * (비공개 해설은 응답에 없다. 토글은 소단원 행 값이라 재렌더 없이 바로 반영된다). 이 강좌의 공개 문항이 아니면 403(존재 여부를 알리지 않는다).
 */
export async function getStudentAnswer(courseId: string, problemId: string): Promise<StudentAnswerView> {
  if (!UUID.test(problemId)) throw forbidden();
  const row = await db.problem.findFirst({
    where: { id: problemId, published: true, unit: { courseId } },
    select: {
      difficulty: true,
      answerHtml: true,
      solutionHtml: true,
      renderVersion: true,
      unit: { select: { solutionVisibleLow: true, solutionVisibleMid: true, solutionVisibleHigh: true } },
    },
  });
  if (!row) throw forbidden();
  const htmls = row.renderVersion === RENDER_VERSION ? row : await renderStale(problemId);
  const urlOf = (blobId: string) => `/api/courses/${courseId}/problems/${problemId}/images/${blobId}`;
  const answerHtml = fillImageUrls(htmls.answerHtml, urlOf);
  if (!unitSolutionVisible(row.unit, row.difficulty)) return { answerHtml };
  return { answerHtml, solutionHtml: fillImageUrls(htmls.solutionHtml, urlOf) };
}
