import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { recheckLink } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string; materialId: string; fileId: string }> };

// 구글 문서 링크의 공개 여부를 다시 확인한다("다시 확인" 버튼, ADR 0018 4절). 본문 없음: 보낼 주소는 서버가 저장한 값에서 만든다. 교사별 분당 한도를 넘으면 429.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const { courseId, materialId, fileId } = await params;
  return jsonNoStore({ file: await recheckLink(teacherId, courseId, pathId(materialId, "자료"), pathId(fileId, "첨부"), now()) });
});
