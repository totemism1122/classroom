import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { AI_SETTINGS_BODY_MAX_BYTES } from "@/modules/ai/constants";
import { getCourseAiSettings, parseCourseAiSettings, saveCourseAiSettings } from "@/modules/ai/admin";
import { jsonNoStore } from "@/modules/courses/http";

type Context = { params: Promise<{ courseId: string }> };

// 내 강좌의 AI 설정(ADR 0024 6절): 켜기와 교사 추가 지침. 학생 일일 한도는 학교 전체 값(ADR 0039)이라 응답에 읽기 전용으로만 실린다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore(await getCourseAiSettings(teacherId, (await params).courseId));
});

// 본문 `{enabled, extraPrompt}`. 지침은 2000자 이하(400), 읽기 전용 학년도는 409 read_only.
export const PUT = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId } = await params;
  await saveCourseAiSettings(teacherId, courseId, parseCourseAiSettings(await readAuthJson(req, { maxBytes: AI_SETTINGS_BODY_MAX_BYTES })));
  return jsonNoStore(await getCourseAiSettings(teacherId, courseId));
});
