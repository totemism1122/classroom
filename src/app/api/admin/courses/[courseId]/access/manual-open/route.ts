import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { parseManualOpen, tabValue } from "@/modules/access/input";
import { closeManual, openManual, teacherAccess } from "@/modules/access/settings";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 지금부터 N분 열기. 본문 `{tab, minutes: 1~1440}`, 이미 열려 있으면 끝 시각을 덮어쓴다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId } = await params;
  const at = now();
  await openManual(teacherId, courseId, parseManualOpen(await readAuthJson(req)), at);
  return jsonNoStore(await teacherAccess(teacherId, courseId, at));
});

// 수동 열기를 끝낸다. 질의 `?tab=`. 없어도 성공한다.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId } = await params;
  await closeManual(teacherId, courseId, tabValue(new URL(req.url).searchParams.get("tab")));
  return jsonNoStore(await teacherAccess(teacherId, courseId, now()));
});
