import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { getCourseThread } from "@/modules/ai/admin";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string; threadId: string }> };

// 질문 스레드 한 건의 대화(오래된 것부터). 내 강좌의 것이 아니거나 없으면 같은 403.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, threadId } = await params;
  return jsonNoStore({ thread: await getCourseThread(teacherId, courseId, threadId) });
});
