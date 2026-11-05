import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { db } from "@/lib/db";
import { commitTemp, filesRoot, newStorageKey, pathForKey, removeStored } from "@/modules/files/storage";
import type { Converter } from "./soffice";

// 변환 작업 한 건(ADR 0018 3절): queued인 docx·xlsx를 pdf로 바꿔 preview_key를 채우고 ready로 바꾼다. 실패는 failed(원본 다운로드만 제공).
// 상태 전이는 모두 `WHERE status = 'queued'` 조건부 UPDATE다: 변환하는 사이 blob이 지워지거나 상태가 바뀌었으면 아무것도 덮어쓰지 않고, 쓴 변환본도 지운다.
// 변환 자체의 실패(시간 초과·soffice 오류·출력 이상)는 결정적이라 재시도하지 않고 failed로 끝낸다. 예외로 던지는 것은 DB 오류뿐이고 pg-boss가 재시도한다.

/** 변환 한 번의 시간 제한. 큐 만료(CONVERT_QUEUE_OPTIONS.expireInSeconds)보다 충분히 짧아야 한다. */
export const CONVERT_TIMEOUT_MS = 120_000;
/** 변환본 크기 상한. 원본 상한(50MiB)의 몇 배를 넘는 출력은 이상으로 본다. */
export const MAX_PREVIEW_BYTES = 200 * 1024 * 1024;

const OOXML = "application/vnd.openxmlformats-officedocument";
const EXTENSION_BY_MIME: Record<string, "docx" | "xlsx"> = {
  [`${OOXML}.wordprocessingml.document`]: "docx",
  [`${OOXML}.spreadsheetml.sheet`]: "xlsx",
};

export type ConvertOutcome = "ready" | "failed" | "skipped";

async function looksLikePdf(path: string): Promise<boolean> {
  const info = await lstat(path); // 링크는 따라가지 않는다
  if (!info.isFile() || info.size === 0 || info.size > MAX_PREVIEW_BYTES) return false;
  const handle = await open(path, "r");
  try {
    const head = Buffer.alloc(5);
    const { bytesRead } = await handle.read(head, 0, 5, 0);
    return bytesRead === 5 && head.toString("latin1") === "%PDF-";
  } finally {
    await handle.close();
  }
}

async function markFailed(blobId: string, reason: string): Promise<ConvertOutcome> {
  console.error("[worker] 변환 실패", blobId, reason);
  await db.fileBlob.updateMany({ where: { id: blobId, status: "queued" }, data: { status: "failed" } });
  return "failed";
}

export async function convertBlob(blobId: string, converter: Converter): Promise<ConvertOutcome> {
  const blob = await db.fileBlob.findUnique({ where: { id: blobId } });
  if (!blob || blob.status !== "queued") return "skipped"; // 이미 지워졌거나 다른 경로로 끝났다(중복 작업)

  const extension = EXTENSION_BY_MIME[blob.mime];
  if (!extension) return await markFailed(blobId, `변환 대상이 아닌 형식: ${blob.mime}`);

  // 작업 폴더는 저장 볼륨의 .tmp 아래에 둔다: 같은 파일 시스템이라 결과를 rename으로 확정할 수 있고, 남은 폴더는 24시간 뒤 정리된다.
  const workDir = join(filesRoot(), ".tmp", `convert-${randomUUID()}`);
  const paths = {
    inputPath: join(workDir, `input.${extension}`),
    outDir: join(workDir, "out"),
    profileDir: join(workDir, "profile"),
    homeDir: join(workDir, "home"),
    tmpDir: join(workDir, "tmp"),
  };
  const outputPath = join(paths.outDir, "input.pdf");

  try {
    await mkdir(workDir, { recursive: true });
    try {
      await copyFile(pathForKey(blob.storageKey), paths.inputPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return await markFailed(blobId, "원본 파일이 디스크에 없습니다.");
      throw error;
    }

    try {
      await converter(paths);
    } catch (error) {
      return await markFailed(blobId, error instanceof Error ? error.message : String(error));
    }
    if (!(await looksLikePdf(outputPath).catch(() => false))) return await markFailed(blobId, "변환 결과가 올바른 pdf가 아닙니다.");

    const previewKey = newStorageKey();
    await commitTemp(outputPath, previewKey);
    try {
      const { count } = await db.fileBlob.updateMany({ where: { id: blobId, status: "queued" }, data: { previewKey, status: "ready" } });
      if (count === 0) {
        await removeStored([previewKey]); // 변환하는 사이 blob이 지워졌다
        return "skipped";
      }
    } catch (error) {
      await removeStored([previewKey]);
      throw error;
    }
    return "ready";
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
