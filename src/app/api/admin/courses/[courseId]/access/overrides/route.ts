import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { parseOverride, parseOverrideKey } from "@/modules/access/input";
import { clearOverride, setOverride, teacherAccess } from "@/modules/access/settings";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 날짜 하루 전체를 열거나 닫는다. 본문 `{tab, date: "YYYY-MM-DD", mode: "open"|"closed"}`, 같은 날짜가 있으면 덮어쓴다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId } = await params;
  await setOverride(teacherId, courseId, parseOverride(await readAuthJson(req)));
  return jsonNoStore(await teacherAccess(teacherId, courseId, now()));
});

// 날짜 예외를 지운다. 질의 `?tab=&date=YYYY-MM-DD`. 없어도 성공한다.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId } = await params;
  await clearOverride(teacherId, courseId, parseOverrideKey(new URL(req.url).searchParams));
  return jsonNoStore(await teacherAccess(teacherId, courseId, now()));
});
