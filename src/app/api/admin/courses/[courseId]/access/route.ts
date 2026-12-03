import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { teacherAccess } from "@/modules/access/settings";

type Context = { params: Promise<{ courseId: string }> };

// 내 강좌의 시간표·날짜 예외·수동 열기 전체와 탭별 지금 상태(ADR 0024 6절).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore(await teacherAccess(teacherId, (await params).courseId, now()));
});
