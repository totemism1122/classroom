import { RenderedHtml } from "@/components/problems/rendered-html";
import type { StudentFileView } from "@/modules/materials/service";
import { AttachmentViewer } from "./attachment-viewer";

// 자료 한 건의 본문과 첨부(이슈 #50). 학생 화면과 교사 미리보기가 같은 컴포넌트를 쓴다(제목·공개 표시는 부르는 화면이 그린다).
// bodyHtml은 서버가 렌더·정화한 HTML이어야 한다(renderMaterialBody의 결과, RenderedHtml 참조).

type Props = {
  bodyHtml: string;
  files: StudentFileView[];
  /** 파일 읽기 API의 앞부분(학생 `/api/courses/:courseId/files`, 교사 `/api/admin/files`) */
  fileBase: string;
  /** 영상 이어보기에 쓸 학생 id. 교사 미리보기는 null */
  studentId: string | null;
};

export function MaterialView({ bodyHtml, files, fileBase, studentId }: Props) {
  return (
    <>
      {bodyHtml.trim() !== "" && <RenderedHtml html={bodyHtml} className="mt-4" data-testid="material-body" />}
      {files.length > 0 && (
        <section aria-label="첨부" className="mt-6 flex flex-col gap-4">
          {files.map((file) => (
            <AttachmentViewer key={file.id} file={file} fileBase={fileBase} studentId={studentId} />
          ))}
        </section>
      )}
    </>
  );
}
