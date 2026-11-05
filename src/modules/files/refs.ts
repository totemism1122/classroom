import type { FileBlob, Prisma, PrismaClient } from "@/generated/prisma/client";

// blob 참조·해제(ADR 0018 "blob 참조·삭제"). 참조 수 열은 없다: 참조는 material_files.blob_id·problem_images.blob_id의 행이고 참조 수는 그 행 수다.
// 참조를 추가하는 쪽은 FK(RESTRICT)가 직렬화해 주므로 여기서 하는 일은 해제와 "참조해도 되는 blob인가" 확인뿐이다.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; // guards·lookup과 같은 대소문자 규칙

/**
 * blob 행을 잠그거나(해제 절차의 FOR UPDATE) 참조 행을 넣어 FK 검사로 걸리는(KEY SHARE) 모든 코드가 같은 blob id 순서를 쓴다. 한 트랜잭션이 여러 blob을 다룰 때
 * 순서가 다르면 한쪽은 b1 → b2, 다른 쪽은 b2 → b1 순으로 서로를 기다려 교착(40P01)한다. 대소문자는 가리지 않는다(DB의 uuid는 소문자).
 */
export const compareBlobIds = (a: string, b: string): number => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};

/** 중복과 null을 없앤 blob id를 잠금 순서(compareBlobIds)로 */
export const uniqueBlobIds = (ids: Iterable<string | null>): string[] => [...new Set([...ids].filter((id): id is string => id !== null))].sort(compareBlobIds);

export type ReleasedBlob = { storageKey: string; previewKey: string | null };

/**
 * blob 해제 절차. 참조 행(material_files 또는 problem_images)을 지운 **같은 트랜잭션**에서 부른다.
 *  1) blob 행을 FOR UPDATE로 먼저 잠근다. 참조를 추가하는 쪽의 FK 검사(KEY SHARE)와 직렬화되고, 마지막 두 참조를 동시에 지우는 두 트랜잭션도 줄 세운다.
 *  2) 별도 문장으로 NOT EXISTS 조건부 DELETE를 한다. READ COMMITTED에서는 이 문장이 새 스냅숏을 받아, 잠금을 기다리는 사이 커밋된 참조를 보고 0행으로 끝난다.
 *     1)과 2)를 한 문장으로 합치면 기다리던 삭제가 옛 스냅숏으로 지우러 가서 항상 23503이 나고 트랜잭션이 중단된다.
 * 지워졌으면 그 키들을 돌려준다(참조가 남았으면 빈 배열). 실제 파일은 **커밋한 뒤에** removeStored로 지운다.
 */
export async function releaseBlob(tx: Pick<Prisma.TransactionClient, "$queryRaw">, blobId: string): Promise<ReleasedBlob[]> {
  await tx.$queryRaw`SELECT id FROM file_blobs WHERE id = ${blobId}::uuid FOR UPDATE`;
  const rows = await tx.$queryRaw<{ storage_key: string; preview_key: string | null }[]>`
    DELETE FROM file_blobs f WHERE f.id = ${blobId}::uuid
      AND NOT EXISTS (SELECT 1 FROM material_files m WHERE m.blob_id = f.id)
      AND NOT EXISTS (SELECT 1 FROM problem_images p WHERE p.blob_id = f.id)
    RETURNING f.storage_key, f.preview_key`;
  return rows.map((row) => ({ storageKey: row.storage_key, previewKey: row.preview_key }));
}

/**
 * 내가 참조해도 되는 blob이면 그 행, 아니면 null.
 *  - "own": 내가 올린 blob만(자료 첨부. 남의 파일은 library-copy로만 가져온다)
 *  - "own-or-referenced": 내가 올렸거나 이미 어떤 자료·문항이 참조 중인 blob(문항 그림. 라이브러리 읽기 대상)
 * 없는 blob·형식 오류·남의 미첨부 blob은 모두 null이라 존재 여부가 드러나지 않는다.
 */
export async function findBlobReferenceableBy(
  client: Pick<PrismaClient, "fileBlob" | "materialFile" | "problemImage">,
  teacherId: string,
  blobId: string,
  scope: "own" | "own-or-referenced",
): Promise<FileBlob | null> {
  if (!UUID.test(blobId)) return null;
  const blob = await client.fileBlob.findUnique({ where: { id: blobId } });
  if (!blob) return null;
  if (blob.createdByTeacherId === teacherId) return blob;
  if (scope === "own") return null;
  const [materialRefs, imageRefs] = await Promise.all([
    client.materialFile.count({ where: { blobId } }),
    client.problemImage.count({ where: { blobId } }),
  ]);
  return materialRefs + imageRefs > 0 ? blob : null;
}
