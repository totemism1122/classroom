import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import { forbidden } from "next/navigation";
import Link from "next/link";
import { MaterialArticle } from "@/components/materials/material-article";
import { MaterialList } from "@/components/materials/material-list";
import { TwoPane } from "@/components/shell/two-pane";
import { HttpError } from "@/lib/errors";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { getPublishedMaterial, listPublishedMaterials } from "@/modules/materials/service";

export const metadata: Metadata = { title: "수업자료" };

// 학생의 수업자료 한 건(이슈 #50). 첫 await가 화면 가드(requireStudentPage)이고, 그 뒤에 서비스가 "내 강좌의 공개된 글"만 읽는다.
// 미공개·타 강좌·없는 id·형식 오류는 서비스가 모두 같은 403으로 던지고(존재 여부를 알리지 않는다), 화면은 같은 403 안내(forbidden.tsx)를 보여 준다.
export default async function MaterialPage({ params }: { params: Promise<{ courseId: string; materialId: string }> }) {
  const { courseId, materialId } = await params;
  const { studentId } = await requireStudentPage(courseId);
  const material = await getPublishedMaterial(courseId, materialId).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 403) forbidden();
    throw error;
  });
  const published = await listPublishedMaterials(courseId);

  return (
    <TwoPane narrow="content" selected={material.id} scrollKey={`${courseId}/${material.category}`} list={<MaterialList courseId={courseId} tab={material.category} published={published} selectedId={material.id} />}>
      <p>
        <Link href={`/courses/${courseId}/materials?tab=${material.category}`} className="inline-flex min-h-touch items-center gap-1 text-accent underline">
          <ArrowLeft aria-hidden className="size-4" />
          수업자료 목록
        </Link>
      </p>
      <MaterialArticle courseId={courseId} studentId={studentId} material={material} />
    </TwoPane>
  );
}
