import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { onlyKeys } from "@/modules/courses/input";
import { markdownField, PROBLEM_REQUEST_MAX_BYTES } from "@/modules/problems/input";
import { previewProblem } from "@/modules/problems/problems";
import { PROBLEM_FIELD_MAX_CHARS } from "@/modules/problems/render";

type Context = { params: Promise<{ courseId: string }> };

// 문항 편집기 미리보기(ADR 0018 2절, #52): 저장하지 않고 서버 렌더러로 렌더만 한다. 필드 검사와 상한은 문항 저장과 같고(위반은 400), DB는 읽기만 한다.
// 본문(bodyMd)은 비어 있어도 된다(편집 중이므로). 그림은 미리보기 그림 주소(GET problem-images?blob=)로 나간다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req, { maxBytes: PROBLEM_REQUEST_MAX_BYTES });
  onlyKeys(body, ["bodyMd", "answerMd", "solutionMd"]);
  const md = {
    body: markdownField(body, "bodyMd", "문항 본문", PROBLEM_FIELD_MAX_CHARS, false) ?? "",
    answer: markdownField(body, "answerMd", "정답", PROBLEM_FIELD_MAX_CHARS, false) ?? "",
    solution: markdownField(body, "solutionMd", "해설", PROBLEM_FIELD_MAX_CHARS, false) ?? "",
  };
  return jsonNoStore(await previewProblem(teacherId, (await params).courseId, md, req.signal));
});
