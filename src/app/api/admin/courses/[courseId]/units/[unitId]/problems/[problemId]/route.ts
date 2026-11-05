import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, onlyKeys, optionalBoolField, pathId } from "@/modules/courses/input";
import { markdownField, parseDifficulty, PROBLEM_REQUEST_MAX_BYTES } from "@/modules/problems/input";
import { deleteProblem, updateProblem, type ProblemPatch } from "@/modules/problems/problems";
import { PROBLEM_FIELD_MAX_CHARS } from "@/modules/problems/render";

type Context = { params: Promise<{ courseId: string; unitId: string; problemId: string }> };

// 문항 수정(공개 여부 포함). 소유 교사만: 다른 교사의 강좌 id로는 가드가 403, 내 강좌 경로에 남의 문항 id를 넣으면 404.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req, { maxBytes: PROBLEM_REQUEST_MAX_BYTES });
  onlyKeys(body, ["difficulty", "bodyMd", "answerMd", "solutionMd", "published"]);
  const fields: ProblemPatch = {
    difficulty: body.difficulty === undefined ? undefined : parseDifficulty(body.difficulty),
    bodyMd: markdownField(body, "bodyMd", "문항 본문", PROBLEM_FIELD_MAX_CHARS, false),
    answerMd: markdownField(body, "answerMd", "정답", PROBLEM_FIELD_MAX_CHARS, false),
    solutionMd: markdownField(body, "solutionMd", "해설", PROBLEM_FIELD_MAX_CHARS, false),
    published: optionalBoolField(body, "published", "공개 여부"),
  };
  if (fields.bodyMd !== undefined && fields.bodyMd.trim() === "") throw invalid("문항 본문이(가) 필요합니다.");
  const patch = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as ProblemPatch;
  if (Object.keys(patch).length === 0) throw invalid("바꿀 항목이 없습니다.");
  const { courseId, unitId, problemId } = await params;
  return jsonNoStore({ problem: await updateProblem(teacherId, courseId, pathId(unitId, "소단원"), pathId(problemId, "문항"), patch, req.signal) });
});

// 문항 삭제: 열람 기록·그림 참조도 함께 지워지고, 다른 참조가 없는 그림 파일은 삭제된다.
export const DELETE = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, unitId, problemId } = await params;
  await deleteProblem(teacherId, courseId, pathId(unitId, "소단원"), pathId(problemId, "문항"));
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
});
