import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { fileResponse } from "@/modules/files/serve";
import { findTeacherProblemImage } from "@/modules/problems/images";

type Context = { params: Promise<{ problemId: string; blobId: string }> };

// 교사의 문항 그림 읽기: 공유 라이브러리 읽기라 어느 교사의 문항이든, 해설의 그림도 읽는다(ADR 0014·0018). 그 문항이 그 blob을 참조해야 한다.
// 이 경로는 proxy의 matcher에서 빠져 있다. 응답의 CSP(`sandbox; default-src 'none'`)는 fileResponse가, 오류의 CSP는 apiRoute가 붙인다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  await requireTeacher();
  const { problemId, blobId } = await params;
  return fileResponse(req, await findTeacherProblemImage(problemId, blobId));
});
