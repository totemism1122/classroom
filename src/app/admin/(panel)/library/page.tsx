import type { Metadata } from "next";
import { LibraryList } from "@/components/admin/library-list";
import { requireTeacherPage } from "@/modules/auth/page-guards";
import { listLibraryMaterials } from "@/modules/materials/library";
import { listLibraryUnits } from "@/modules/problems/library";

export const metadata: Metadata = { title: "라이브러리" };

// 공유 라이브러리(ADR 0014): 교사라면 누구나 모든 교사의 자료·소단원을 읽는다. 목록은 제목·소유 교사·강좌·수정 시각뿐이다(학생 관련 값 없음).
export default async function LibraryPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  await requireTeacherPage();
  const kind = (await searchParams).kind === "units" ? "units" : "materials";
  return <LibraryList kind={kind} items={kind === "units" ? await listLibraryUnits() : await listLibraryMaterials()} />;
}
