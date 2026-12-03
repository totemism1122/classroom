import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { pathTab, parseWindows } from "@/modules/access/input";
import { replaceWindows, teacherAccess } from "@/modules/access/settings";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string; tab: string }> };

// 그 탭의 시간표 전체를 바꾼다. 본문 `{windows: [{weekday, start: "HH:MM", end: "HH:MM"}]}`, 빈 배열이면 시간표를 지워 그 탭은 항상 열림. 읽기 전용 학년도는 409 read_only.
export const PUT = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, tab } = await params;
  const body = await readAuthJson(req, { maxBytes: 16 * 1024 });
  await replaceWindows(teacherId, courseId, pathTab(tab), parseWindows(body));
  return jsonNoStore(await teacherAccess(teacherId, courseId, now()));
});
