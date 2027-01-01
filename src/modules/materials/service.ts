import { Prisma } from "@/generated/prisma/client";
import type { BlobStatus, MaterialCategory, MaterialFileKind } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { findBlobReferenceableBy, releaseBlob, uniqueBlobIds } from "@/modules/files/refs";
import { sanitizeFileName } from "@/modules/files/serve";
import { formatForExtension } from "@/modules/files/sniff";
import { removeStored } from "@/modules/files/storage";
import { storeUpload } from "@/modules/files/upload";
import { RENDER_VERSION } from "@/modules/problems/render";
import { renderStaleMaterial } from "@/modules/problems/render-cache";
import { analyzeMaterialBody } from "./body";
import { checkGdocPublic, takeGdocCheck, tooManyChecks } from "./gdoc-check";
import { linkEmbed, parseLink, type LinkEmbed } from "./links";
import { MAX_FILES_PER_MATERIAL } from "./limits";

// 수업자료 게시판 서비스(ADR 0018, 이슈 #49). 교사 쪽 함수는 모두 teacherId·courseId로 강좌 소유를 다시 확인하고(loadOwnCourse, 절대 규칙 2),
// 자료·첨부 조회에는 강좌 조건(`courseId`)을 건다. 남의 강좌의 자료 id를 내 강좌 경로에 넣어도 404다(존재 여부를 알리지 않는다).
// 학생 쪽 함수는 requireStudent(courseId)가 확인한 강좌의 **공개된** 자료만 읽는다. 없는 자료·미공개·타 강좌는 같은 403이다(ADR 0018 2절).
// 파일(blob)의 해제는 refs.ts의 releaseBlob 한 곳이다: 참조 행을 지운 같은 트랜잭션에서 부르고, 실제 파일은 커밋한 뒤에 지운다.
// audit meta에는 id·종류·개수만 싣는다(제목·파일 이름·주소는 싣지 않는다).
// 본문 렌더(ADR 0020): 저장할 때 worker 풀에서 렌더해 body_html에 함께 저장한다(트랜잭션 밖에서 먼저). 학생 읽기는 저장된 HTML을 줄 뿐 렌더하지 않는다(render_version이 현재가 아닌 행만 예외).

const notFound = (what = "자료") => new HttpError(404, `${what}를 찾을 수 없습니다.`);
const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");
const invalid = (message: string) => new HttpError(400, message, "invalid_request");

// ---- 보기(view) ----

export type BlobView = { name: string; size: number; mime: string; status: BlobStatus; /** 변환본(pdf)을 받을 수 있다 */ preview: boolean };
export type FileView = {
  id: string;
  kind: MaterialFileKind;
  title: string;
  sort: number;
  blob: BlobView | null;
  /** 링크 종류의 정규화 주소와 임베드 정보. 저장한 주소에서 다시 만든다. */
  link: ({ url: string } & LinkEmbed) | null;
  /** gdoc_link의 공개 검사 결과: true 공개, false 비공개(학생에게는 로그인 화면이 뜬다), null 검사 전·검사 못 함 */
  linkPublic: boolean | null;
};
export type MaterialSummary = {
  id: string;
  category: MaterialCategory;
  title: string;
  pinned: boolean;
  published: boolean;
  copiedFromId: string | null;
  createdAt: string;
  updatedAt: string;
  files: FileView[];
};
export type MaterialDetail = MaterialSummary & { bodyMd: string };

export const FILE_SELECT = {
  id: true,
  kind: true,
  title: true,
  sort: true,
  externalUrl: true,
  linkPublic: true,
  blob: { select: { originalName: true, size: true, mime: true, status: true, previewKey: true } },
} satisfies Prisma.MaterialFileSelect;
export const FILE_ORDER = [{ sort: "asc" }, { id: "asc" }] satisfies Prisma.MaterialFileOrderByWithRelationInput[];
// 고정 글이 먼저, 그다음 최신순. id는 같은 시각의 순서를 고정한다.
const MATERIAL_ORDER = [{ pinned: "desc" }, { createdAt: "desc" }, { id: "desc" }] satisfies Prisma.MaterialOrderByWithRelationInput[];

const SUMMARY_SELECT = {
  id: true,
  category: true,
  title: true,
  pinned: true,
  published: true,
  copiedFromId: true,
  createdAt: true,
  updatedAt: true,
  files: { select: FILE_SELECT, orderBy: FILE_ORDER },
} satisfies Prisma.MaterialSelect;
const DETAIL_SELECT = { ...SUMMARY_SELECT, bodyMd: true } satisfies Prisma.MaterialSelect;

type FileRow = Prisma.MaterialFileGetPayload<{ select: typeof FILE_SELECT }>;

/** 저장한 링크 주소에서 임베드 정보를 다시 만든다. 해석하지 못하는 값(손상·옛 형식)은 그 첨부만 link: null로 두고 기록한다. 한 행 때문에 목록 전체가 실패하면 안 된다. */
function linkOf(fileId: string, externalUrl: string | null): FileView["link"] {
  if (!externalUrl) return null;
  try {
    return { url: externalUrl, ...linkEmbed(parseLink(externalUrl)) };
  } catch (error) {
    console.error("저장된 링크를 해석하지 못했습니다", fileId, error);
    return null;
  }
}

export function toFileView(row: FileRow): FileView {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    sort: row.sort,
    blob: row.blob
      ? { name: row.blob.originalName, size: row.blob.size, mime: row.blob.mime, status: row.blob.status, preview: row.blob.status === "ready" && row.blob.previewKey !== null }
      : null,
    link: linkOf(row.id, row.externalUrl),
    linkPublic: row.linkPublic,
  };
}

function toSummary(row: Prisma.MaterialGetPayload<{ select: typeof SUMMARY_SELECT }>): MaterialSummary {
  return { ...row, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(), files: row.files.map(toFileView) };
}

const toDetail = (row: Prisma.MaterialGetPayload<{ select: typeof DETAIL_SELECT }>): MaterialDetail => ({ ...toSummary(row), bodyMd: row.bodyMd });

// ---- 교사: 자료 ----

export async function listMaterials(teacherId: string, courseId: string): Promise<MaterialSummary[]> {
  await loadOwnCourse(teacherId, courseId);
  return (await db.material.findMany({ where: { courseId }, select: SUMMARY_SELECT, orderBy: MATERIAL_ORDER })).map(toSummary);
}

export async function getMaterial(teacherId: string, courseId: string, materialId: string): Promise<MaterialDetail> {
  await loadOwnCourse(teacherId, courseId);
  const row = await db.material.findFirst({ where: { id: materialId, courseId }, select: DETAIL_SELECT });
  if (!row) throw notFound();
  return toDetail(row);
}

export type MaterialInput = { category: MaterialCategory; title: string; bodyMd: string; pinned: boolean; published: boolean };

export async function createMaterial(teacherId: string, courseId: string, input: MaterialInput, signal?: AbortSignal): Promise<MaterialDetail> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const bodyHtml = await analyzeMaterialBody(input.bodyMd, signal);
  return db.$transaction(async (tx) => {
    const row = await tx.material.create({ data: { courseId, ...input, bodyHtml, renderVersion: RENDER_VERSION }, select: DETAIL_SELECT });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.create", target: row.id, meta: { pinned: row.pinned, published: row.published } }, tx);
    return toDetail(row);
  });
}

export async function updateMaterial(teacherId: string, courseId: string, materialId: string, patch: Partial<MaterialInput>, signal?: AbortSignal): Promise<MaterialDetail> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const rendered = patch.bodyMd !== undefined ? { bodyHtml: await analyzeMaterialBody(patch.bodyMd, signal), renderVersion: RENDER_VERSION } : {};
  return db.$transaction(async (tx) => {
    const { count } = await tx.material.updateMany({ where: { id: materialId, courseId }, data: { ...patch, ...rendered } });
    if (count !== 1) throw notFound();
    const row = await tx.material.findFirstOrThrow({ where: { id: materialId, courseId }, select: DETAIL_SELECT });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.update", target: materialId, meta: { fields: Object.keys(patch) } }, tx);
    return toDetail(row);
  });
}

/** 자료 행을 잠근다(첨부 추가·삭제·순서·자료 삭제를 직렬화한다). 이 강좌의 자료가 아니면 false. */
async function lockMaterial(tx: Prisma.TransactionClient, courseId: string, materialId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM materials WHERE id = ${materialId}::uuid AND course_id = ${courseId}::uuid FOR UPDATE`;
  return rows.length === 1;
}

type ReleasedKeys = { storageKey: string; previewKey: string | null }[];
const keysOf = (released: ReleasedKeys) => released.flatMap((r) => [r.storageKey, r.previewKey]);

/** 참조를 지운 트랜잭션 안에서 blob 해제 절차를 돌린다(blob id 순서(refs.ts)로 잠가 다른 삭제·복사와 교착하지 않게 한다). */
async function releaseBlobs(tx: Prisma.TransactionClient, blobIds: (string | null)[]): Promise<ReleasedKeys> {
  const released: ReleasedKeys = [];
  for (const blobId of uniqueBlobIds(blobIds)) released.push(...(await releaseBlob(tx, blobId)));
  return released;
}

/** 자료와 첨부를 지운다. 첨부 행 → 자료 행 → blob 해제(참조가 남은 blob은 남는다)를 한 트랜잭션에서 하고, 파일은 커밋한 뒤에 지운다. */
export async function deleteMaterial(teacherId: string, courseId: string, materialId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const released = await db.$transaction(async (tx) => {
    if (!(await lockMaterial(tx, courseId, materialId))) throw notFound();
    const files = await tx.materialFile.findMany({ where: { materialId }, select: { blobId: true } });
    await tx.materialFile.deleteMany({ where: { materialId } });
    await tx.material.deleteMany({ where: { id: materialId, courseId } });
    const keys = await releaseBlobs(tx, files.map((f) => f.blobId));
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.delete", target: materialId, meta: { files: files.length } }, tx);
    return keys;
  });
  await removeStored(keysOf(released));
}

// ---- 교사: 첨부 ----

const tooManyFiles = () => new HttpError(409, `첨부는 자료 하나에 ${MAX_FILES_PER_MATERIAL}개까지 붙일 수 있습니다.`, "too_many_files");

/**
 * 첨부를 붙이기 전의 사전 확인: 이 강좌의 자료이고 아직 자리가 있는지. 업로드는 본문(최대 50MB)을 받기 전에 걸러 헛수고를 막는다.
 * 최종 판정은 insertFile이 자료 행 잠금 안에서 다시 한다(동시 요청이 사전 확인을 함께 통과할 수 있다).
 */
async function requireRoomInMaterial(courseId: string, materialId: string): Promise<void> {
  const material = await db.material.findFirst({ where: { id: materialId, courseId }, select: { _count: { select: { files: true } } } });
  if (!material) throw notFound();
  if (material._count.files >= MAX_FILES_PER_MATERIAL) throw tooManyFiles();
}

type NewFile = { kind: MaterialFileKind; title: string; blobId: string | null; externalUrl: string | null; linkPublic: boolean | null };

const referenceGone = () => new HttpError(409, "파일이 그 사이 지워졌습니다. 다시 올려 주세요.", "conflict");

async function insertFile(teacherId: string, courseId: string, materialId: string, file: NewFile): Promise<FileView> {
  try {
    return await db.$transaction(async (tx) => {
      if (!(await lockMaterial(tx, courseId, materialId))) throw notFound();
      const { _count, _max } = await tx.materialFile.aggregate({ where: { materialId }, _count: true, _max: { sort: true } });
      if (_count >= MAX_FILES_PER_MATERIAL) throw tooManyFiles();
      const row = await tx.materialFile.create({ data: { materialId, ...file, sort: (_max.sort ?? -1) + 1 }, select: FILE_SELECT });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.file_add", target: materialId, meta: { kind: file.kind } }, tx);
      return toFileView(row);
    });
  } catch (error) {
    // 참조하려던 blob이 그 사이 지워졌다(고아 정리). FK(RESTRICT)가 막은 것이므로 참조 행은 만들어지지 않았다(ADR 0018).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") throw referenceGone();
    throw error;
  }
}

const DOCUMENT_KINDS = new Set<MaterialFileKind>(["pdf", "hwp", "docx", "xlsx"]);
const NOT_A_DOCUMENT = "자료에는 pdf·docx·xlsx·hwp·hwpx 파일만 올릴 수 있습니다. 그림은 문항에 올려 주세요.";

/** 파일 이름의 확장자로 본 첨부 종류. 자료에 붙일 수 있는 문서 형식이 아니면 null. */
function documentKindOf(fileName: string): MaterialFileKind | null {
  const kind = formatForExtension(sanitizeFileName(fileName))?.kind;
  return kind && DOCUMENT_KINDS.has(kind as MaterialFileKind) ? (kind as MaterialFileKind) : null;
}

/** 새로 올린 blob의 정리: 참조가 없으면 행을 지우고 파일도 지운다. 정리가 실패해도 원래 오류를 가리지 않는다(남은 blob은 24시간 뒤 worker가 정리한다). */
async function discardBlob(blobId: string): Promise<void> {
  try {
    const released = await db.$transaction((tx) => releaseBlob(tx, blobId));
    await removeStored(keysOf(released));
  } catch (error) {
    console.error("올린 파일 정리 실패", blobId, error);
  }
}

/**
 * 파일을 받아 저장하고(storeUpload) 자료에 붙인다. 한 요청으로 끝나므로 붙이지 못한 고아 blob이 남지 않는다.
 * 본문을 읽기 전에 강좌 소유·읽기 전용·자료 존재·형식(문서만)을 먼저 확인한다.
 */
export async function uploadAttachment(teacherId: string, courseId: string, materialId: string, req: Request, rawName: string | null): Promise<FileView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await requireRoomInMaterial(courseId, materialId);
  // 그림 확장자는 본문을 받기 전에 거절한다(그 밖의 허용 밖 확장자·위장은 storeUpload가 415로 거절한다).
  if (rawName && formatForExtension(sanitizeFileName(rawName))?.kind === "image") throw new HttpError(415, NOT_A_DOCUMENT, "unsupported_media_type");
  const blob = await storeUpload(teacherId, req, rawName);
  try {
    return await insertFile(teacherId, courseId, materialId, { kind: documentKindOf(blob.name)!, title: blob.name, blobId: blob.id, externalUrl: null, linkPublic: null });
  } catch (error) {
    await discardBlob(blob.id);
    throw error;
  }
}

/** 이미 올린 blob(범용 업로드의 응답)을 자료에 붙인다. 내가 올린 blob만 된다: 남의 파일은 library-copy로만 가져온다(ADR 0018). */
export async function attachBlob(teacherId: string, courseId: string, materialId: string, blobId: string, title: string | null): Promise<FileView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  await requireRoomInMaterial(courseId, materialId);
  const blob = await findBlobReferenceableBy(db, teacherId, blobId, "own");
  if (!blob) throw invalid("올린 파일을 찾을 수 없습니다.");
  const kind = documentKindOf(blob.originalName);
  if (!kind) throw invalid(NOT_A_DOCUMENT);
  return insertFile(teacherId, courseId, materialId, { kind, title: title ?? blob.originalName, blobId: blob.id, externalUrl: null, linkPublic: null });
}

const DEFAULT_LINK_TITLES = { document: "구글 문서", spreadsheets: "구글 시트", presentation: "구글 슬라이드" } as const;

/** 링크(구글 문서·유튜브·Vimeo)를 붙인다. 구글 문서는 공개 여부를 HEAD로 확인해 함께 저장한다. 비공개·검사 불가여도 저장한다(화면이 경고한다). */
export async function attachLink(teacherId: string, courseId: string, materialId: string, rawUrl: string, title: string | null, at: Date): Promise<FileView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const link = parseLink(rawUrl);
  await requireRoomInMaterial(courseId, materialId);
  let linkPublic: boolean | null = null;
  if (link.kind === "gdoc_link") {
    // 분당 한도를 넘으면 저장은 하되 검사만 건너뛴다(null). 교사가 "다시 확인"으로 나중에 확인한다.
    if ((await takeGdocCheck(teacherId, at)).allowed) linkPublic = await checkGdocPublic(link);
  }
  const defaultTitle = link.kind === "gdoc_link" ? DEFAULT_LINK_TITLES[link.docKind] : link.provider === "youtube" ? "영상 (유튜브)" : "영상 (Vimeo)";
  return insertFile(teacherId, courseId, materialId, { kind: link.kind, title: title ?? defaultTitle, blobId: null, externalUrl: link.url, linkPublic });
}

/** 구글 문서 링크의 공개 여부를 다시 확인한다(교사가 "다시 확인"을 누를 때). 분당 한도를 넘으면 429. */
export async function recheckLink(teacherId: string, courseId: string, materialId: string, fileId: string, at: Date): Promise<FileView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const file = await db.materialFile.findFirst({ where: { id: fileId, materialId, material: { courseId } }, select: { kind: true, externalUrl: true } });
  if (!file) throw notFound("첨부");
  if (file.kind !== "gdoc_link" || !file.externalUrl) throw invalid("구글 문서 링크만 공개 여부를 확인할 수 있습니다.");
  const link = parseLink(file.externalUrl);
  if (link.kind !== "gdoc_link") throw invalid("구글 문서 링크만 공개 여부를 확인할 수 있습니다.");
  const budget = await takeGdocCheck(teacherId, at);
  if (!budget.allowed) throw tooManyChecks(budget.retryAfterSeconds);
  const linkPublic = await checkGdocPublic(link);
  return db.$transaction(async (tx) => {
    const { count } = await tx.materialFile.updateMany({ where: { id: fileId, materialId, material: { courseId } }, data: { linkPublic } });
    if (count !== 1) throw notFound("첨부"); // 그 사이 지워졌다
    const row = await tx.materialFile.findFirstOrThrow({ where: { id: fileId }, select: FILE_SELECT });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.link_check", target: materialId, meta: { public: linkPublic } }, tx);
    return toFileView(row);
  });
}

export async function renameFile(teacherId: string, courseId: string, materialId: string, fileId: string, title: string): Promise<FileView> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return db.$transaction(async (tx) => {
    const { count } = await tx.materialFile.updateMany({ where: { id: fileId, materialId, material: { courseId } }, data: { title } });
    if (count !== 1) throw notFound("첨부");
    const row = await tx.materialFile.findFirstOrThrow({ where: { id: fileId }, select: FILE_SELECT });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.file_update", target: materialId, meta: { fields: ["title"] } }, tx);
    return toFileView(row);
  });
}

/** 첨부를 지운다. 참조 행을 지운 같은 트랜잭션에서 blob 해제 절차를 돌리고(다른 자료가 같은 blob을 참조하면 blob은 남는다), 파일은 커밋 뒤에 지운다. */
export async function removeFile(teacherId: string, courseId: string, materialId: string, fileId: string): Promise<void> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  const released = await db.$transaction(async (tx) => {
    if (!(await lockMaterial(tx, courseId, materialId))) throw notFound();
    const file = await tx.materialFile.findFirst({ where: { id: fileId, materialId }, select: { blobId: true, kind: true } });
    if (!file) throw notFound("첨부");
    await tx.materialFile.deleteMany({ where: { id: fileId, materialId } });
    const keys = await releaseBlobs(tx, [file.blobId]);
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.file_remove", target: materialId, meta: { kind: file.kind } }, tx);
    return keys;
  });
  await removeStored(keysOf(released));
}

/** 첨부 순서를 바꾼다. order는 이 자료의 첨부 id 전부를 한 번씩, 원하는 순서로 담아야 한다. */
export async function reorderFiles(teacherId: string, courseId: string, materialId: string, order: string[]): Promise<FileView[]> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return db.$transaction(async (tx) => {
    if (!(await lockMaterial(tx, courseId, materialId))) throw notFound();
    const ids = (await tx.materialFile.findMany({ where: { materialId }, select: { id: true } })).map((f) => f.id);
    if (order.length !== ids.length || new Set(order).size !== order.length || !order.every((id) => ids.includes(id))) {
      throw invalid("순서에는 이 자료의 첨부가 한 번씩 모두 들어 있어야 합니다.");
    }
    for (const [index, id] of order.entries()) await tx.materialFile.updateMany({ where: { id, materialId }, data: { sort: index } });
    await record({ actorType: "teacher", actorId: teacherId, courseId, action: "material.file_reorder", target: materialId, meta: { files: order.length } }, tx);
    return (await tx.materialFile.findMany({ where: { materialId }, select: FILE_SELECT, orderBy: FILE_ORDER })).map(toFileView);
  });
}

// ---- 학생: 공개된 자료만 ----

export type StudentFileView = Omit<FileView, "linkPublic">;
export type StudentMaterialSummary = { id: string; category: MaterialCategory; title: string; pinned: boolean; createdAt: string; updatedAt: string; fileCount: number };
/** 학생에게는 원문(bodyMd)이 아니라 서버가 렌더·정화해 저장해 둔 HTML(bodyHtml)만 간다(ADR 0018 7절). 교사의 한 건 조회(MaterialDetail)는 편집을 위해 원문을 준다. */
export type StudentMaterialDetail = Omit<StudentMaterialSummary, "fileCount"> & { bodyHtml: string; files: StudentFileView[] };

// 학생용 select는 교사 쪽(DETAIL_SELECT)과 따로 둔다: 공개 여부·복사 원본·공개 검사 결과 같은 교사용 필드가 학생 응답으로 새지 않게 한다.
const STUDENT_DETAIL_SELECT = {
  id: true,
  category: true,
  title: true,
  pinned: true,
  createdAt: true,
  updatedAt: true,
  bodyHtml: true,
  renderVersion: true,
  files: { select: FILE_SELECT, orderBy: FILE_ORDER },
} satisfies Prisma.MaterialSelect;

// 공개 검사 결과는 교사 화면용이다(학생 응답에 싣지 않는다).
const toStudentFile = (file: FileView): StudentFileView => ({ id: file.id, kind: file.kind, title: file.title, sort: file.sort, blob: file.blob, link: file.link });

/** courseId는 requireStudent가 세션의 강좌와 맞다고 확인한 값이다. 공개(published) 자료만, 고정 글이 먼저. */
export async function listPublishedMaterials(courseId: string): Promise<StudentMaterialSummary[]> {
  const rows = await db.material.findMany({
    where: { courseId, published: true },
    select: { id: true, category: true, title: true, pinned: true, createdAt: true, updatedAt: true, _count: { select: { files: true } } },
    orderBy: MATERIAL_ORDER,
  });
  return rows.map(({ _count, createdAt, updatedAt, ...row }) => ({ ...row, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(), fileCount: _count.files }));
}

const RECENT_LIMIT = 5;
export type RecentMaterial = Pick<StudentMaterialSummary, "id" | "category" | "title" | "updatedAt">;

/** 학생 홈의 새 글(ADR 0040 5절): 내 강좌의 공개 글 가운데 since부터 올리거나 고친 것, 최신순. */
export async function listRecentMaterials(courseId: string, since: Date): Promise<RecentMaterial[]> {
  const rows = await db.material.findMany({
    where: { courseId, published: true, updatedAt: { gte: since } },
    select: { id: true, category: true, title: true, updatedAt: true },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    take: RECENT_LIMIT,
  });
  return rows.map(({ updatedAt, ...row }) => ({ ...row, updatedAt: updatedAt.toISOString() }));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 타 강좌·미공개·없는 id·형식 오류는 모두 같은 403이다(존재 여부를 알리지 않는다). */
export async function getPublishedMaterial(courseId: string, materialId: string): Promise<StudentMaterialDetail> {
  if (!UUID.test(materialId)) throw forbidden();
  const row = await db.material.findFirst({ where: { id: materialId, courseId, published: true }, select: STUDENT_DETAIL_SELECT });
  if (!row) throw forbidden();
  return {
    id: row.id,
    category: row.category,
    title: row.title,
    pinned: row.pinned,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    bodyHtml: row.renderVersion === RENDER_VERSION ? row.bodyHtml : await renderStaleMaterial(row.id),
    files: row.files.map((file) => toStudentFile(toFileView(file))),
  };
}
