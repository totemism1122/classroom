import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { MaterialView } from "@/components/materials/material-view";
import { GuardedLink } from "@/components/shell/guarded-link";
import { courseLabel, formatSeoulDateTime } from "@/lib/format";
import { orNotFound } from "@/lib/page-errors";
import { requireCoursePage } from "@/modules/auth/page-guards";
import { getCourse } from "@/modules/courses/courses";
import { pathId } from "@/modules/courses/input";
import { getMaterial } from "@/modules/materials/service";
import { renderStaleMaterial } from "@/modules/problems/render-cache";

export const metadata: Metadata = { title: "자료 미리보기" };

// 교사의 자료 미리보기(이슈 #50): 학생 화면과 같은 뷰어로 본문·첨부를 그린다. 첫 줄 가드: 내 강좌가 아니면 403 화면, 내 강좌에 없는 자료 id는 404 화면.
// 공개 전 글도 볼 수 있다(교사 본인의 강좌). 파일은 교사 읽기 경로(/api/admin/files)로 받고, 영상 이어보기는 하지 않는다(학생 기기의 기능).
export default async function MaterialPreviewPage({ params }: { params: Promise<{ courseId: string; materialId: string }> }) {
  const { courseId, materialId } = await params;
  const { teacherId } = await requireCoursePage(courseId);
  const [course, material] = await Promise.all([getCourse(teacherId, courseId), orNotFound(() => getMaterial(teacherId, courseId, pathId(materialId, "자료")))]);
  // 저장해 둔 렌더 결과(body_html)를 읽고, 규칙이 바뀌어 낡았으면 채워 쓴다(ADR 0020). 학생 읽기와 같은 경로라 미리보기가 학생 화면과 다르지 않다. 소유 확인은 위 getMaterial이 했다.
  const bodyHtml = await renderStaleMaterial(material.id);

  return (
    <>
      <p>
        <GuardedLink href={`/admin/courses/${courseId}/materials`} className="inline-flex min-h-touch items-center gap-1 text-accent underline">
          <ArrowLeft aria-hidden className="size-4" />
          {courseLabel(course)} 자료 목록
        </GuardedLink>
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{material.title}</h1>
      <p className="mt-1 text-fg-muted">
        자료 미리보기 · {material.published ? "학생에게 공개 중" : "비공개"} · {formatSeoulDateTime(material.updatedAt)}
      </p>
      {!material.published && (
        <p role="status" className="mt-4 rounded border border-warning bg-bg-subtle p-3">
          아직 학생에게 공개되지 않은 글입니다. 학생 화면에서는 보이지 않습니다.
        </p>
      )}
      <MaterialView bodyHtml={bodyHtml} files={material.files} fileBase="/api/admin/files" studentId={null} />
    </>
  );
}
