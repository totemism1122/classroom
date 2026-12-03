import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { markAllRead } from "@/modules/auth/notifications";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";

// 내 범위의 읽지 않은 알림을 모두 읽음으로 바꾼다(ADR 0023 3절).
export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireTeacher();
  assertSameSiteRequest(req);
  return jsonNoStore({ updated: await markAllRead(teacherId, now()) });
});
