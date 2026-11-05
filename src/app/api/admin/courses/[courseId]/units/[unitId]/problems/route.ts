import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, onlyKeys, pathId } from "@/modules/courses/input";
import { markdownField, parseDifficulty, PROBLEM_REQUEST_MAX_BYTES } from "@/modules/problems/input";
import { createProblem, listProblems } from "@/modules/problems/problems";
import { PROBLEM_FIELD_MAX_CHARS } from "@/modules/problems/render";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 소단원의 모든 문항(비공개 포함): 마크다운 원문과 교사용 그림 주소로 렌더한 HTML. 정답·해설도 교사에게는 모두 나간다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const { courseId, unitId } = await params;
  return jsonNoStore({ problems: await listProblems(teacherId, courseId, pathId(unitId, "소단원")) });
});

// 문항 추가: published를 주지 않으면 비공개로 시작한다(true를 주면 바로 공개). 그림 참조는 저장할 때 검증한다(내가 올렸거나 이미 참조 중인 png·jpg·webp만, 아니면 400).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req, { maxBytes: PROBLEM_REQUEST_MAX_BYTES });
  onlyKeys(body, ["difficulty", "bodyMd", "answerMd", "solutionMd", "published"]);
  if (body.published !== undefined && typeof body.published !== "boolean") throw invalid("공개 여부는 true 또는 false여야 합니다.");
  const input = {
    difficulty: parseDifficulty(body.difficulty),
    bodyMd: markdownField(body, "bodyMd", "문항 본문", PROBLEM_FIELD_MAX_CHARS, true)!,
    answerMd: markdownField(body, "answerMd", "정답", PROBLEM_FIELD_MAX_CHARS, false) ?? "",
    solutionMd: markdownField(body, "solutionMd", "해설", PROBLEM_FIELD_MAX_CHARS, false) ?? "",
    published: body.published ?? false,
  };
  const { courseId, unitId } = await params;
  return jsonNoStore({ problem: await createProblem(teacherId, courseId, pathId(unitId, "소단원"), input, req.signal) }, 201);
});
