"use client";

import type { TeacherAttachmentView } from "@/modules/sheets/teacher-entries";
import { Thumb } from "./image-dialog";
import { useDialogFocus } from "./use-dialog-focus";

// 교사가 보는 학생 사진 창(이슈 111): 셀에 있는 사진과 제출본에만 남은 사진(사용자 결정 Q)을 구분해 보인다. 읽기 전용이다(절대 규칙 4).

type Props = {
  title: string;
  courseId: string;
  entryId: string;
  /** 이 칸의 사진 */
  photos: TeacherAttachmentView[];
  onClose: () => void;
};

const urlOf = (courseId: string, entryId: string, id: string) => `/api/admin/courses/${courseId}/entries/${entryId}/attachments/${id}`;
const noop = () => {};

export function TeacherImageDialog({ title, courseId, entryId, photos, onClose }: Props) {
  const { sectionRef, onKeyDown } = useDialogFocus(onClose);
  const current = photos.filter((p) => !p.preserved);
  const preserved = photos.filter((p) => p.preserved);
  const list = (items: TeacherAttachmentView[], label: string) => (
    <ul className="flex flex-wrap gap-3">
      {items.map((p, i) => (
        <Thumb key={p.id} src={urlOf(courseId, entryId, p.id)} label={`${label} ${i + 1}`} removable={false} onRemove={noop} />
      ))}
    </ul>
  );
  return (
    <div className="fixed inset-0 z-50" onKeyDown={onKeyDown}>
      <button type="button" tabIndex={-1} aria-label="사진 창 닫기" className="absolute inset-0 bg-fg/40" onClick={onClose} />
      <section ref={sectionRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-testid="teacher-photo-dialog" className="outline-none absolute inset-x-0 top-0 mx-auto flex max-h-dvh max-w-reading flex-col gap-3 overflow-auto rounded-b border border-line bg-bg p-4 shadow-lg">
        <h2 className="font-semibold">{title}</h2>
        {current.length > 0 ? list(current, "사진") : <p className="text-fg-muted">지금 이 칸에 있는 사진이 없습니다.</p>}
        {preserved.length > 0 && (
          <div data-testid="preserved-photos" className="flex flex-col gap-2">
            <p className="font-semibold">제출본 사진</p>
            <p className="text-head font-normal text-fg-muted">학생이 제출한 뒤 칸에서 뺐거나 행을 지웠지만, 제출본이 가리키는 사진이라 남겨 둔 것입니다.</p>
            {list(preserved, "제출본 사진")}
          </div>
        )}
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="inline-flex min-h-touch items-center justify-center rounded bg-accent px-6 font-semibold text-white hover:bg-accent-hover">
            닫기
          </button>
        </div>
      </section>
    </div>
  );
}
