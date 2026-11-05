import { apiRoute } from "@/lib/errors";
import { requireStudent } from "@/modules/auth/guards";
import { fileResponse } from "@/modules/files/serve";
import { findStudentProblemImage } from "@/modules/problems/images";

type Context = { params: Promise<{ courseId: string; problemId: string; blobId: string }> };

// 학생의 문항 그림 읽기(ADR 0018 2절): 내 강좌의 공개 문항이 그 blob을 참조할 때만. 본문·정답 그림은 항상, 해설 그림은 해설이 공개된 뒤에만(아니면 403).
// 이 경로는 proxy의 matcher에서 빠져 있다. 응답의 CSP는 fileResponse가, 오류의 CSP는 apiRoute가 붙인다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireStudent((await params).courseId);
  const { courseId, problemId, blobId } = await params;
  return fileResponse(req, await findStudentProblemImage(courseId, problemId, blobId));
});
