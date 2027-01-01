import { Pin } from "lucide-react";
import { formatSeoulDateTime } from "@/lib/format";
import type { StudentMaterialDetail } from "@/modules/materials/service";
import { MaterialView } from "./material-view";

// 학생 화면의 글 한 건: 제목·날짜·본문·첨부. 글 화면(h1)과 목록 옆에 저절로 보이는 첫 글(h2, 첨부는 두 칸일 때만)이 함께 쓴다.

type Props = { courseId: string; studentId: string; material: StudentMaterialDetail; auto?: boolean };

export function MaterialArticle({ courseId, studentId, material, auto = false }: Props) {
  const Title = auto ? "h2" : "h1";
  return (
    <article data-testid="material-content">
      <Title className="mt-1 flex items-center gap-2 text-2xl font-semibold">
        {material.pinned && <Pin aria-label="고정된 글" className="size-5 shrink-0 text-accent" />}
        <span className="min-w-0 break-words">{material.title}</span>
      </Title>
      <p className="mt-1 text-fg-muted">{formatSeoulDateTime(material.updatedAt)}</p>
      <MaterialView bodyHtml={material.bodyHtml} files={material.files} fileBase={`/api/courses/${courseId}/files`} studentId={studentId} wideOnlyFiles={auto} />
    </article>
  );
}
