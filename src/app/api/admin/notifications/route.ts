import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { listNotifications, parseQuery } from "@/modules/auth/notifications";
import { jsonNoStore } from "@/modules/courses/http";

// 내 알림 목록과 읽지 않은 수(머리글 배지). 범위는 ADR 0023 3절: teacherId + 내 강좌 또는 강좌·학생 없는 알림.
export const GET = apiRoute(async (req: Request) => {
  const { teacherId } = await requireTeacher();
  return jsonNoStore(await listNotifications(teacherId, parseQuery(new URL(req.url).searchParams)));
});
