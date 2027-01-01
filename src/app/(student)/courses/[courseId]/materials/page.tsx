import type { Metadata } from "next";
import { MaterialArticle } from "@/components/materials/material-article";
import { MaterialList } from "@/components/materials/material-list";
import { TwoPane } from "@/components/shell/two-pane";
import { HttpError } from "@/lib/errors";
import { CATEGORY_LABELS, materialTab } from "@/lib/material-kinds";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { getPublishedMaterial, listPublishedMaterials } from "@/modules/materials/service";

type Props = { params: Promise<{ courseId: string }>; searchParams: Promise<{ tab?: string | string[] }> };

// 탭마다 제목을 나눈다(방문 기록·탭 목록에서 구분). 주소의 탭 값만 읽고 DB는 읽지 않는다.
export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  return { title: `${CATEGORY_LABELS[materialTab((await searchParams).tab)]} - 수업자료` };
}

// 학생의 수업자료 목록(이슈 #50, ADR 0018). 첫 await가 화면 가드(requireStudentPage)이고, 그 뒤에야 자료를 읽는다.
// 목록은 내 강좌의 공개된 글만, 고정 글이 먼저이며 서비스가 정한 순서 그대로다.
// 영상자료·문서자료 하위 탭(ADR 0026)은 `?tab=`을 바꾸는 링크다: 주소에 남아 새로고침·뒤로 가기에 유지된다.
// 두 칸(1024px 이상, ADR 0040 6절)에서는 목록 옆에 첫 글을 보인다(주소는 그대로). 한 칸에서는 목록만 보인다.
export default async function MaterialsPage({ params, searchParams }: Props) {
  const { courseId } = await params;
  const { studentId } = await requireStudentPage(courseId);
  const tab = materialTab((await searchParams).tab);
  const published = await listPublishedMaterials(courseId);
  const firstId = published.find((material) => material.category === tab)?.id;
  const first = firstId
    ? await getPublishedMaterial(courseId, firstId).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 403) return null; // 목록을 읽은 직후 비공개가 되었다
        throw error;
      })
    : null;

  return (
    <TwoPane narrow="list" selected={first?.id} scrollKey={`${courseId}/${tab}`} list={<MaterialList courseId={courseId} tab={tab} published={published} selectedId={first?.id} auto />}>
      {first && <MaterialArticle courseId={courseId} studentId={studentId} material={first} auto />}
    </TwoPane>
  );
}
