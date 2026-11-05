import { Paperclip, Pin } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { formatSeoulDateTime } from "@/lib/format";
import { requireStudentPage } from "@/modules/auth/page-guards";
import { listPublishedMaterials } from "@/modules/materials/service";

export const metadata: Metadata = { title: "수업자료" };

// 학생의 수업자료 목록(이슈 #50, ADR 0018). 첫 await가 화면 가드(requireStudentPage)이고, 그 뒤에야 자료를 읽는다.
// 목록은 내 강좌의 공개된 글만, 고정 글이 먼저이며 서비스가 정한 순서 그대로다.
export default async function MaterialsPage({ params }: { params: Promise<{ courseId: string }> }) {
  const { courseId } = await params;
  await requireStudentPage(courseId);
  const materials = await listPublishedMaterials(courseId);

  return (
    <>
      <h1 className="text-2xl font-semibold">수업자료</h1>
      {materials.length === 0 ? (
        <p className="mt-6 rounded border border-line bg-bg-subtle p-4 text-fg-muted">아직 올라온 수업자료가 없습니다.</p>
      ) : (
        <ul className="mt-6 flex flex-col gap-2" aria-label="수업자료 목록">
          {materials.map((material) => (
            <li key={material.id}>
              <Link
                href={`/courses/${courseId}/materials/${material.id}`}
                data-testid="material-item"
                className="flex min-h-touch flex-col gap-1 rounded border border-line bg-bg p-4 hover:bg-accent-soft"
              >
                <span className="flex items-center gap-2 font-semibold">
                  {material.pinned && <Pin aria-label="고정된 글" className="size-4 shrink-0 text-accent" />}
                  <span className="min-w-0 break-words">{material.title}</span>
                </span>
                <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-head font-normal text-fg-muted">
                  <span>{formatSeoulDateTime(material.updatedAt)}</span>
                  {material.fileCount > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Paperclip aria-hidden className="size-4" />
                      첨부 {material.fileCount}개
                    </span>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
