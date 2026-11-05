import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import type { ServedFile } from "./serve";

// 파일 응답 대상 조회. fileId는 material_files.id다(ADR 0018 2절).
// 교수 자료(자료 첨부)는 공유 라이브러리라 학생 데이터 조회 조건(절대 규칙 2)이 아니라 강좌 소속·공개 조건을 건다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** original: 업로드한 원본, preview: docx·xlsx의 pdf 변환본(worker가 만든다) */
export type FileVariant = "original" | "preview";

const BLOB_SELECT = { storageKey: true, originalName: true, mime: true, previewKey: true, status: true } as const;

type BlobRow = { storageKey: string; originalName: string; mime: string; previewKey: string | null; status: string };

function served(blob: BlobRow, variant: FileVariant): ServedFile {
  if (variant === "original") return { storageKey: blob.storageKey, mime: blob.mime, name: blob.originalName };
  // 변환본은 변환이 끝난(ready) 뒤에만 있다. 아니면 원본만 제공한다.
  if (!blob.previewKey || blob.status !== "ready") throw new HttpError(404, "변환본이 없습니다.");
  return { storageKey: blob.previewKey, mime: "application/pdf", name: blob.originalName.replace(/\.[^./\\]*$/, "") + ".pdf" };
}

export function parseVariant(value: string | null): FileVariant {
  if (value === null || value === "original") return "original";
  if (value === "preview") return "preview";
  throw new HttpError(400, "variant는 original 또는 preview여야 합니다.");
}

/**
 * 학생: 내 강좌의 **공개된** 자료에 붙은 저장 파일만. 타 강좌·미공개·없는 id·형식 오류·링크 종류는 모두 같은 403이다(존재 여부를 알리지 않는다, ADR 0018 2절).
 * courseId는 requireStudent가 세션의 강좌와 맞다고 확인한 값이다.
 */
export async function findStudentFile(courseId: string, fileId: string, variant: FileVariant): Promise<ServedFile> {
  const forbidden = () => new HttpError(403, "접근 권한이 없습니다.");
  if (!UUID.test(fileId)) throw forbidden();
  const file = await db.materialFile.findFirst({
    where: { id: fileId, blobId: { not: null }, material: { courseId, published: true } },
    select: { blob: { select: BLOB_SELECT } },
  });
  if (!file?.blob) throw forbidden();
  return served(file.blob, variant);
}

/** 교사: 공유 라이브러리 읽기라 어느 교사의 어느 자료 파일이든 본다(ADR 0014). 없으면 404. */
export async function findTeacherFile(fileId: string, variant: FileVariant): Promise<ServedFile> {
  const notFound = () => new HttpError(404, "파일을 찾을 수 없습니다.");
  if (!UUID.test(fileId)) throw notFound();
  const file = await db.materialFile.findFirst({ where: { id: fileId, blobId: { not: null } }, select: { blob: { select: BLOB_SELECT } } });
  if (!file?.blob) throw notFound();
  return served(file.blob, variant);
}
