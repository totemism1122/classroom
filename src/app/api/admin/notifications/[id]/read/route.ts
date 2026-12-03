import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { markRead } from "@/modules/auth/notifications";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ id: string }> };

// 알림 읽음 처리. 범위 밖 id는 없는 id와 같은 403이고, 이미 읽은 알림은 200으로 기존 readAt을 돌려준다(ADR 0023 3절).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher();
  assertSameSiteRequest(req);
  return jsonNoStore(await markRead(teacherId, (await params).id, now()));
});
