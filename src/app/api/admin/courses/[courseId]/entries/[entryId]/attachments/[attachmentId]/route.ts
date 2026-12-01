import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { fileResponse } from "@/modules/files/serve";
import { findTeacherAttachment } from "@/modules/sheets/attachments";
import { ownedPathId } from "@/modules/sheets/entries";

type Context = { params: Promise<{ courseId: string; entryId: string; attachmentId: string }> };

// 교사의 학생 사진 읽기: 내 강좌의 엔트리에 붙은 첨부만(`template: { courseId, course: { teacherId } }`, owner도 마찬가지). 없거나 남의 것이면 같은 403.
// 읽기만 한다(교사는 학생 입력을 쓸 수 없다, 절대 규칙 4). 이 경로는 proxy의 matcher에서 빠져 있다(ADR 0019).
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, entryId, attachmentId } = await params;
  return fileResponse(req, await findTeacherAttachment(teacherId, courseId, ownedPathId(entryId), ownedPathId(attachmentId)));
});
