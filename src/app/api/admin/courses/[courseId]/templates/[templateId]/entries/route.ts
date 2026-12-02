import { apiRoute } from "@/lib/errors";
import { readAuthJson } from "@/modules/auth/auth-request";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { bodyId, onlyKeys, pathId } from "@/modules/courses/input";
import { entryResponse } from "@/modules/sheets/entries-http";
import { createTeacherEntry, listTemplateEntries } from "@/modules/sheets/teacher-entries";

type Context = { params: Promise<{ courseId: string; templateId: string }> };

// 템플릿별 엔트리 목록: 강좌의 현재 명단 + 엔트리 기준으로 이동·비활성 학생의 엔트리(ADR 0022 이슈 111). 내 강좌의 템플릿만(아니면 404).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, templateId } = await params;
  return jsonNoStore(await listTemplateEntries(teacherId, courseId, pathId(templateId, "템플릿")));
});

// 엔트리가 없는 학생에게 empty 엔트리를 만든다. 학생은 이 템플릿의 강좌 학생만(아니면 404), 이미 있으면 409 entry_exists.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, templateId } = await params;
  const body = await readAuthJson(req, { maxBytes: 1024 });
  onlyKeys(body, ["studentId"]);
  return entryResponse(await createTeacherEntry(teacherId, courseId, pathId(templateId, "템플릿"), bodyId(body.studentId, "학생")), 201);
});
