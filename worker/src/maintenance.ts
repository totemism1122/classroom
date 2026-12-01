import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PgBoss } from "pg-boss";
import { db } from "@/lib/db";
import { CONVERT_QUEUE, type ConvertJobData } from "@/modules/files/convert-queue";
import { ENTRY_DIR, filesRoot, isEntryStorageKey, isStorageKey, removeStored } from "@/modules/files/storage";

// 주기 정리(ADR 0018 1·3절, 학생 첨부는 ADR 0022 2절 이슈 109). 한 번의 실행은 여섯 가지를 차례로 한다. 한 단계가 실패해도 나머지는 계속한다.
//  1) 고아 blob: 24시간이 지났는데 어떤 자료·문항도 참조하지 않는 file_blobs 행(업로드 후 저장을 안 한 경우)을 한 문장으로 지우고, 커밋 뒤에 파일을 지운다.
//  2) 고아 파일: 업로드 도중 프로세스가 죽어 남은 .tmp 항목과, DB 행(storage_key·preview_key) 없이 남은 확정 파일. 기준은 mtime 24시간.
//  3) 변환 대기가 24시간을 넘긴 queued blob은 failed로 바꾼다(영원히 "변환 중"으로 남지 않게).
//  4) 큐 등록이 빠진 queued blob을 다시 등록한다(업로드 직후 등록 실패·큐 유실 대비). singletonKey 덕에 이미 작업이 있으면 무시된다.
//  5) 고아 학생 첨부: 24시간이 지났는데 엔트리의 셀이 가리키지 않는 entry_attachments 행(업로드 후 셀에 안 붙음)을 지우고 커밋 뒤에 파일을 지운다.
//  6) 학생 첨부 고아 파일: `entry/` 아래에서 DB 행 없이 남은 확정 파일(커밋 뒤 삭제 실패 등). 교수 자료의 2)는 2자리 폴더만 훑으므로 entry/를 건드리지 않는다.

const HOUR_MS = 3_600_000;
export const ORPHAN_AGE_MS = 24 * HOUR_MS;
/** 업로드 직후에는 등록 중일 수 있으므로 이 시간이 지난 queued만 다시 등록한다. */
export const REQUEUE_AFTER_MS = 5 * 60_000;

type DbError = { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; kind?: string } } } };

/** PostgreSQL 23503(외래 키 위반). Prisma가 감싸는 모양이 경로(raw·모델)마다 달라 여러 자리를 본다. */
export function isForeignKeyViolation(error: unknown): boolean {
  const e = error as DbError;
  const cause = e?.meta?.driverAdapterError?.cause;
  return e?.code === "P2003" || e?.meta?.code === "23503" || cause?.originalCode === "23503" || cause?.kind === "ForeignKeyConstraintViolation";
}

export type DeletedBlob = { storageKey: string; previewKey: string | null };

/**
 * 고아 blob 정리 문장(ADR 0018 1절). 후보를 SKIP LOCKED로 잠그고(다른 트랜잭션이 잠근 행은 건너뛴다) 바깥 조건에서 참조를 한 번 더 센다.
 * 바깥 NOT EXISTS도 문장 시작 때의 스냅숏으로 평가되므로, 그 뒤에 커밋된 참조는 못 본다. 좁은 틈에서는 RESTRICT가 23503으로
 * 문장 전체를 거절한다. 피해는 없고(행은 그대로) 다음 주기에 다시 돌므로 오류 없이 빈 목록을 돌려준다.
 * 파일은 지우지 않는다: 호출자가 이 문장이 커밋된 뒤에 지운다.
 */
export async function deleteOrphanBlobs(client: Pick<typeof db, "$queryRaw"> = db): Promise<DeletedBlob[]> {
  try {
    const rows = await client.$queryRaw<{ storage_key: string; preview_key: string | null }[]>`
      WITH c AS (
        SELECT f.id FROM file_blobs f WHERE f.created_at < now() - interval '24 hours'
          AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
          AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
        FOR UPDATE SKIP LOCKED)
      DELETE FROM file_blobs f WHERE f.id IN (SELECT id FROM c)
        AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
        AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
      RETURNING f.storage_key, f.preview_key`;
    return rows.map((row) => ({ storageKey: row.storage_key, previewKey: row.preview_key }));
  } catch (error) {
    if (!isForeignKeyViolation(error)) throw error;
    console.warn("[worker] 고아 blob 정리 중 새 참조가 끼어들어 이번 주기는 건너뜁니다(다음 주기에 다시).");
    return [];
  }
}

const STORAGE_DIR = /^[0-9a-f]{2}$/;
const KEY_BATCH = 500;

/** `.tmp`의 오래된 항목(업로드 도중 죽은 임시 파일, 남은 변환 작업 폴더)과 DB에 없는 확정 파일을 지운다. 지운 수를 돌려준다. */
export async function removeStaleFiles(now: Date = new Date()): Promise<{ tmp: number; unreferenced: number }> {
  const root = filesRoot();
  const cutoff = now.getTime() - ORPHAN_AGE_MS;
  let tmp = 0;
  let unreferenced = 0;

  const tmpDir = join(root, ".tmp");
  for (const name of await readdir(tmpDir).catch(() => [])) {
    const path = join(tmpDir, name);
    const info = await lstat(path).catch(() => null);
    if (info && info.mtimeMs < cutoff) {
      await rm(path, { recursive: true, force: true });
      tmp++;
    }
  }

  const candidates: string[] = [];
  for (const dir of await readdir(root).catch(() => [])) {
    if (!STORAGE_DIR.test(dir)) continue;
    for (const name of await readdir(join(root, dir)).catch(() => [])) {
      const key = `${dir}/${name}`;
      if (!isStorageKey(key)) continue; // 서버가 만든 키 모양이 아닌 것은 건드리지 않는다
      const info = await lstat(join(root, key)).catch(() => null);
      if (info?.isFile() && info.mtimeMs < cutoff) candidates.push(key);
    }
  }
  for (let i = 0; i < candidates.length; i += KEY_BATCH) {
    const keys = candidates.slice(i, i + KEY_BATCH);
    const rows = await db.fileBlob.findMany({ where: { OR: [{ storageKey: { in: keys } }, { previewKey: { in: keys } }] }, select: { storageKey: true, previewKey: true } });
    const known = new Set(rows.flatMap((row) => [row.storageKey, row.previewKey]));
    const orphans = keys.filter((key) => !known.has(key));
    await removeStored(orphans);
    unreferenced += orphans.length;
  }
  return { tmp, unreferenced };
}

/**
 * 고아 학생 첨부 정리 문장(ADR 0022 2절 이슈 109). 만든 지 24시간이 지났고 엔트리의 `data_json`이 그 칸(`rows[]`의 `id = row_id`인 행의 `cells[column_key]`)의 id 배열에 담고 있지 않은 첨부 행을 지운다. 제출 스냅숏(`reason = submit`)이 가리키는 첨부는 제외한다(사용자 결정 Q).
 * 후보를 첨부와 그 엔트리 행 둘 다 `FOR UPDATE ... SKIP LOCKED`로 잡는다: 업로드·PATCH·DELETE는 모두 엔트리 행을 FOR UPDATE로 잠그므로 진행 중인 쓰기와 직렬화되고(잠긴 엔트리는 건너뛴다),
 * 잠금을 기다리는 사이 PATCH가 셀에 붙였다면 잠근 엔트리 행의 새 data_json으로 조건을 다시 평가한다. 파일은 지우지 않는다: 호출자가 이 문장이 커밋된 뒤에 지운다.
 */
export async function deleteOrphanAttachments(now: Date = new Date(), client: Pick<typeof db, "$queryRaw"> = db): Promise<string[]> {
  const cutoff = new Date(now.getTime() - ORPHAN_AGE_MS);
  const rows = await client.$queryRaw<{ storage_key: string }[]>`
    WITH c AS (
      SELECT a.id FROM entry_attachments a JOIN sheet_entries e ON e.id = a.entry_id
      WHERE a.created_at < ${cutoff}
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.data_json -> 'rows') = 'array' THEN e.data_json -> 'rows' ELSE '[]'::jsonb END) r
          WHERE r ->> 'id' = a.row_id AND jsonb_exists(r -> 'cells' -> a.column_key, a.id::text))
        AND NOT EXISTS (
          SELECT 1 FROM sheet_entry_versions v WHERE v.entry_id = a.entry_id AND v.reason = 'submit'
            AND jsonb_path_exists(v.data_json, '$.rows[*].cells.*[*] ? (@ == $id)', jsonb_build_object('id', a.id::text)))
      FOR UPDATE OF a, e SKIP LOCKED)
    DELETE FROM entry_attachments a WHERE a.id IN (SELECT id FROM c) RETURNING a.storage_key`;
  return rows.map((row) => row.storage_key);
}

/** `entry/<ab>/<uuid>` 확정 파일 중 DB 행이 없고 mtime이 24시간 지난 것을 지운다. 지운 수를 돌려준다. */
export async function removeStaleEntryFiles(now: Date = new Date()): Promise<number> {
  const root = join(filesRoot(), ENTRY_DIR);
  const cutoff = now.getTime() - ORPHAN_AGE_MS;
  const candidates: string[] = [];
  for (const dir of await readdir(root).catch(() => [])) {
    if (!STORAGE_DIR.test(dir)) continue;
    for (const name of await readdir(join(root, dir)).catch(() => [])) {
      const key = `${ENTRY_DIR}/${dir}/${name}`;
      if (!isEntryStorageKey(key)) continue;
      const info = await lstat(join(root, dir, name)).catch(() => null);
      if (info?.isFile() && info.mtimeMs < cutoff) candidates.push(key);
    }
  }
  let removed = 0;
  for (let i = 0; i < candidates.length; i += KEY_BATCH) {
    const keys = candidates.slice(i, i + KEY_BATCH);
    const known = new Set((await db.entryAttachment.findMany({ where: { storageKey: { in: keys } }, select: { storageKey: true } })).map((row) => row.storageKey));
    const orphans = keys.filter((key) => !known.has(key));
    await removeStored(orphans);
    removed += orphans.length;
  }
  return removed;
}

/** 변환 대기가 24시간을 넘긴 queued blob을 failed로 바꾼다. */
export async function failStaleQueued(now: Date = new Date()): Promise<number> {
  const { count } = await db.fileBlob.updateMany({
    where: { status: "queued", createdAt: { lt: new Date(now.getTime() - ORPHAN_AGE_MS) } },
    data: { status: "failed" },
  });
  return count;
}

/** 큐 등록이 빠졌을 수 있는 queued blob(5분~24시간)을 다시 등록한다. */
export async function requeueQueued(boss: Pick<PgBoss, "send">, now: Date = new Date()): Promise<number> {
  const blobs = await db.fileBlob.findMany({
    where: { status: "queued", createdAt: { lt: new Date(now.getTime() - REQUEUE_AFTER_MS), gte: new Date(now.getTime() - ORPHAN_AGE_MS) } },
    select: { id: true },
  });
  for (const { id } of blobs) await boss.send(CONVERT_QUEUE, { blobId: id } satisfies ConvertJobData, { singletonKey: id });
  return blobs.length;
}

async function step(label: string, run: () => Promise<number | Record<string, number>>): Promise<void> {
  try {
    const result = await run();
    const total = typeof result === "number" ? result : Object.values(result).reduce((sum, n) => sum + n, 0);
    if (total > 0) console.log(`[worker] 정리: ${label}`, result);
  } catch (error) {
    console.error(`[worker] 정리 실패: ${label}`, error);
  }
}

export async function runMaintenance(boss: Pick<PgBoss, "send">, now: Date = new Date()): Promise<void> {
  await step("고아 blob", async () => {
    const deleted = await deleteOrphanBlobs();
    await removeStored(deleted.flatMap((blob) => [blob.storageKey, blob.previewKey])); // 커밋(문장 종료) 뒤에 파일을 지운다
    return deleted.length;
  });
  await step("고아 파일", () => removeStaleFiles(now));
  await step("변환 대기 초과", () => failStaleQueued(now));
  await step("큐 재등록", () => requeueQueued(boss, now));
  await step("고아 학생 첨부", async () => {
    const keys = await deleteOrphanAttachments(now);
    await removeStored(keys); // 커밋(문장 종료) 뒤에 파일을 지운다
    return keys.length;
  });
  await step("학생 첨부 고아 파일", () => removeStaleEntryFiles(now));
}
