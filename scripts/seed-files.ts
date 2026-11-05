// 시드용 파일 등록: scripts/fixtures/의 샘플을 서버가 올린 파일과 같은 모양의 file_blobs 행으로 만든다.
// storeUpload를 거치지 않는 이유: docx·xlsx는 업로드 직후 변환 큐(pg-boss)에 넣는데, 시드는 큐도 worker도 없는 로컬에서 돌고
// 미리 만든 pdf를 변환본으로 바로 붙여 두어야 한다. 그래서 같은 부품(형식 판정 sniffUpload, 저장 키·경로 storage, 한 행 저장)을 그대로 쓰고 큐 등록만 뺐다.
// 만든 blob을 자료에 붙이거나 문항 그림으로 참조하는 일은 서비스(attachBlob, createProblem)가 한다.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { db } from "@/lib/db";
import { sanitizeFileName } from "@/modules/files/serve";
import { bufferSource, sniffUpload } from "@/modules/files/sniff";
import { commitTemp, newStorageKey, newTempPath } from "@/modules/files/storage";

const FIXTURES = join(import.meta.dirname, "fixtures");

/** 확인을 통과한 바이트를 새 저장 키로 확정한다. */
async function store(name: string, bytes: Buffer, expectedKind?: "pdf") {
  const sniffed = await sniffUpload(name, bufferSource(bytes));
  if (!sniffed.ok) throw new Error(`샘플 파일 ${name}이(가) 형식 검사를 통과하지 못했습니다(${sniffed.reason}). scripts/fixtures를 확인하세요.`);
  if (expectedKind && sniffed.format.kind !== expectedKind) throw new Error(`샘플 파일 ${name}은(는) ${expectedKind}여야 합니다.`);
  const tempPath = await newTempPath();
  await writeFile(tempPath, bytes);
  const storageKey = newStorageKey();
  await commitTemp(tempPath, storageKey);
  return { storageKey, format: sniffed.format };
}

export type SeedBlob = { id: string; name: string };

/**
 * 샘플 파일 하나를 teacherId가 올린 것으로 등록한다. displayName은 화면에 보이는 파일 이름(확장자는 샘플과 같아야 한다).
 * previewFixture(pdf)를 주면 변환이 끝난 것(ready)으로 두고 변환본으로 붙인다: docx·xlsx를 worker 없이도 미리볼 수 있다.
 */
export async function seedBlob(teacherId: string, fixture: string, displayName: string, previewFixture?: string): Promise<SeedBlob> {
  const name = sanitizeFileName(displayName);
  const bytes = await readFile(join(FIXTURES, fixture));
  const original = await store(name, bytes);
  const preview = previewFixture ? await store("preview.pdf", await readFile(join(FIXTURES, previewFixture)), "pdf") : null;
  const blob = await db.fileBlob.create({
    data: {
      storageKey: original.storageKey,
      originalName: name,
      mime: original.format.mime,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      previewKey: preview?.storageKey ?? null,
      status: preview ? "ready" : original.format.status,
      createdByTeacherId: teacherId,
    },
  });
  return { id: blob.id, name };
}
