import type { MaterialCategory } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { record } from "@/modules/audit";
import { compareBlobIds } from "@/modules/files/refs";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { LIBRARY_COURSE_SELECT, toLibraryItem, type LibraryItem } from "@/modules/courses/library-origin";
import { RENDER_VERSION } from "@/modules/problems/render";
import { renderStaleMaterial } from "@/modules/problems/render-cache";
import { guardConflict } from "@/modules/problems/units";
import { FILE_ORDER, FILE_SELECT, toFileView, type FileView } from "./service";

// 공유 라이브러리의 자료(ADR 0014, 0018 이력 #55). 읽기는 교사라면 누구나(라우트가 requireTeacher()로 막는다) 모든 교사의 자료를 본다: 자료는 공유 대상이고 학생 데이터가 아니다.
// 복사는 requireTeacher(courseId)를 통과한 내 강좌로만 넣는다(loadOwnCourse가 다시 확인). 사본은 `copied_from_id`로 출처만 기록하고 비공개·고정 해제로 시작한다(동기화 없음).
// 파일은 복제하지 않는다: 첨부 행을 새로 만들어 같은 blob을 가리키면 그것이 참조 수 +1이다(ADR 0018 "blob 참조·삭제").
// 렌더 캐시(ADR 0020)는 원본 값을 그대로 쓴다. 자료 본문에는 그림이 없어 자리표시자가 없고, render_version이 현재가 아니면 원본처럼 읽을 때 채운다.

const notFound = () => new HttpError(404, "자료를 찾을 수 없습니다.");

export async function listLibraryMaterials(): Promise<LibraryItem[]> {
  const rows = await db.material.findMany({
    select: { id: true, title: true, updatedAt: true, course: { select: LIBRARY_COURSE_SELECT } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });
  return rows.map((row) => toLibraryItem("material", row));
}

export type LibraryMaterialDetail = LibraryItem & { category: MaterialCategory; bodyHtml: string; files: FileView[] };

/** 미리보기: 렌더해 둔 본문과 첨부. 원문(마크다운)은 싣지 않는다. */
export async function getLibraryMaterial(materialId: string): Promise<LibraryMaterialDetail> {
  const row = await db.material.findUnique({
    where: { id: materialId },
    select: { id: true, category: true, title: true, updatedAt: true, bodyHtml: true, renderVersion: true, course: { select: LIBRARY_COURSE_SELECT }, files: { select: FILE_SELECT, orderBy: FILE_ORDER } },
  });
  if (!row) throw notFound();
  return {
    ...toLibraryItem("material", row),
    category: row.category,
    bodyHtml: row.renderVersion === RENDER_VERSION ? row.bodyHtml : await renderStaleMaterial(row.id),
    files: row.files.map(toFileView),
  };
}

/**
 * 자료와 첨부를 내 강좌로 복사한다. 읽기 전용 학년도의 강좌면 409. 원본이 없으면 404.
 * 첨부 행은 blob id 순서로 넣는다: 해제 절차(releaseBlob)가 blob을 id 순서로 잠그므로 같은 순서로 참조를 걸어야 둘이 서로를 기다리며 교착하지 않는다.
 * 읽는 사이 원본 첨부가 지워져 blob이 사라졌으면 FK가 막아(P2003) 통째로 되돌리고 409다.
 */
export async function copyMaterial(teacherId: string, courseId: string, sourceId: string): Promise<{ id: string; files: number }> {
  assertWritable(await loadOwnCourse(teacherId, courseId));
  return guardConflict(() =>
    db.$transaction(async (tx) => {
      const source = await tx.material.findUnique({
        where: { id: sourceId },
        select: {
          category: true,
          title: true,
          bodyMd: true,
          bodyHtml: true,
          renderVersion: true,
          files: { select: { kind: true, title: true, sort: true, blobId: true, externalUrl: true, linkPublic: true }, orderBy: FILE_ORDER },
        },
      });
      if (!source) throw notFound();
      const { files, ...fields } = source;
      const copy = await tx.material.create({ data: { courseId, copiedFromId: sourceId, ...fields }, select: { id: true } }); // pinned·published는 기본값(false)
      const byBlob = [...files].sort((a, b) => compareBlobIds(a.blobId ?? "", b.blobId ?? ""));
      await tx.materialFile.createMany({ data: byBlob.map((file) => ({ materialId: copy.id, ...file })) });
      await record({ actorType: "teacher", actorId: teacherId, courseId, action: "library.copy", target: copy.id, meta: { kind: "material", sourceId, files: files.length } }, tx);
      return { id: copy.id, files: files.length };
    }),
  );
}
