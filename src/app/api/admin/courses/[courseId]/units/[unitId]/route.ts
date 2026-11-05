import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, onlyKeys, optionalBoolField, optionalTextField, pathId } from "@/modules/courses/input";
import { deleteUnit, updateUnit, type UnitPatch } from "@/modules/problems/units";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 소단원 수정: 이름·표기·제목과 난이도별 해설 공개(solutionVisibleLow·Mid·High).
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["chapter", "section", "title", "solutionVisibleLow", "solutionVisibleMid", "solutionVisibleHigh"]);
  const fields: UnitPatch = {
    chapter: optionalTextField(body, "chapter", "대단원", 100),
    section: optionalTextField(body, "section", "소단원 표기", 20),
    title: optionalTextField(body, "title", "소단원 제목", 100),
    solutionVisibleLow: optionalBoolField(body, "solutionVisibleLow", "하 난이도 해설 공개"),
    solutionVisibleMid: optionalBoolField(body, "solutionVisibleMid", "중 난이도 해설 공개"),
    solutionVisibleHigh: optionalBoolField(body, "solutionVisibleHigh", "상 난이도 해설 공개"),
  };
  const patch = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as UnitPatch;
  if (Object.keys(patch).length === 0) throw invalid("바꿀 항목이 없습니다.");
  const { courseId, unitId } = await params;
  return jsonNoStore({ unit: await updateUnit(teacherId, courseId, pathId(unitId, "소단원"), patch) });
});

// 문항이 남아 있으면 409.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, unitId } = await params;
  await deleteUnit(teacherId, courseId, pathId(unitId, "소단원"));
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
