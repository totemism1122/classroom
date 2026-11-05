import { Download, ExternalLink, FileText, Link2, Video } from "lucide-react";
import { formatFileSize } from "@/lib/format";
import type { StudentFileView } from "@/modules/materials/service";
import { PdfViewer } from "./pdf-viewer";
import { VideoEmbed } from "./video-embed";

// 자료 첨부 한 건의 뷰어(이슈 #50). 학생 화면과 교사 미리보기가 같은 컴포넌트를 쓴다: 다른 것은 파일을 받는 주소(fileBase)와 이어보기 대상(studentId)뿐이다.
//  - pdf: PDF.js(canvas). docx·xlsx: 변환이 끝났으면(preview) 변환본 pdf를 같은 뷰어로, 아니면 변환 상태 안내와 원본 내려받기.
//  - hwp: 학생 기기에서 열리지 않을 수 있어 내려받기만(교사가 pdf를 함께 올리도록 편집기가 안내한다).
//  - 구글 문서: iframe(+ 새 창). 영상: 유튜브(nocookie)·Vimeo iframe + 이어보기.
// 파일 주소는 항상 같은 출처 API 경로다. "새 창에서 열기"·"내려받기"는 PDF.js가 실패해도 쓸 수 있는 길이다.

type Props = {
  file: StudentFileView;
  /** 파일 읽기 API의 앞부분: 학생 `/api/courses/:courseId/files`, 교사 미리보기 `/api/admin/files` */
  fileBase: string;
  /** 영상 이어보기에 쓸 학생 id. null(교사 미리보기)이면 이어보기를 하지 않는다. */
  studentId: string | null;
};

const LINK = "inline-flex min-h-touch items-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft";
const KIND_LABEL: Record<StudentFileView["kind"], string> = {
  pdf: "PDF",
  docx: "워드(docx)",
  xlsx: "엑셀(xlsx)",
  hwp: "한글(hwp)",
  video_link: "영상",
  video: "영상",
  gdoc_link: "구글 문서",
  other: "파일",
};

export function AttachmentViewer({ file, fileBase, studentId }: Props) {
  const url = `${fileBase}/${file.id}`;
  const previewUrl = `${url}?variant=preview`;
  const blob = file.blob;
  const link = file.link;

  // pdf로 보여 줄 수 있으면 그 주소. 원본이 pdf이거나 변환이 끝난 docx·xlsx.
  let pdfSrc: string | null = null;
  let notice: string | null = null;
  if (blob) {
    if (file.kind === "pdf") pdfSrc = url;
    else if (file.kind === "docx" || file.kind === "xlsx") {
      if (blob.preview) {
        pdfSrc = previewUrl;
        notice = "원본 파일을 pdf로 바꾼 화면입니다. 모양이 원본과 조금 다를 수 있습니다.";
      } else if (blob.status === "queued") notice = "pdf로 바꾸는 중입니다. 잠시 뒤에 다시 열어 보세요. 그 전에는 원본을 내려받을 수 있습니다.";
      else notice = "화면에서 보여 줄 수 없습니다. 원본을 내려받아 열어 주세요.";
    } else if (file.kind === "hwp") notice = "한글(hwp) 파일은 이 화면에서 열 수 없습니다. 내려받아 한글 프로그램으로 열어 주세요. 열리지 않으면 선생님께 pdf를 부탁하세요.";
  }

  return (
    <section aria-label={file.title} data-testid="attachment-view" data-kind={file.kind} className="rounded border border-line bg-bg p-4">
      <h3 className="flex items-center gap-2 text-lg font-semibold">
        {link ? link.provider === "gdoc" ? <Link2 aria-hidden className="size-5 shrink-0" /> : <Video aria-hidden className="size-5 shrink-0" /> : <FileText aria-hidden className="size-5 shrink-0" />}
        <span className="min-w-0 break-words">{file.title}</span>
        <span className="text-head font-normal text-fg-muted">{KIND_LABEL[file.kind]}</span>
      </h3>

      <div className="mt-3">
        {link && (link.provider === "gdoc" ? (
          <iframe
            src={link.embedUrl}
            title={file.title}
            data-testid="gdoc-frame"
            referrerPolicy="strict-origin-when-cross-origin"
            className="aspect-[4/3] w-full rounded border border-line bg-bg-subtle"
          />
        ) : (
          <VideoEmbed fileId={file.id} title={file.title} provider={link.provider} embedUrl={link.embedUrl} studentId={studentId} />
        ))}
        {pdfSrc && <PdfViewer src={pdfSrc} title={file.title} />}
        {notice && (
          <p role="note" className="rounded bg-bg-subtle p-3 text-fg-muted">
            {notice}
          </p>
        )}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        {link && (
          <a href={link.openUrl} target="_blank" rel="noopener noreferrer" className={LINK}>
            <ExternalLink aria-hidden className="size-5" />
            새 창에서 열기
          </a>
        )}
        {pdfSrc && (
          <a href={pdfSrc} target="_blank" rel="noopener noreferrer" className={LINK}>
            <ExternalLink aria-hidden className="size-5" />
            새 창에서 열기
          </a>
        )}
        {blob && (
          <a href={url} download={blob.name} className={LINK}>
            <Download aria-hidden className="size-5" />
            {file.kind === "pdf" ? "내려받기" : "원본 내려받기"} ({formatFileSize(blob.size)})
          </a>
        )}
      </div>
    </section>
  );
}
