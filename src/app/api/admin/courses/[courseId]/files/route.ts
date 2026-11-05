import { withApiCsp } from "@/lib/csp";
import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { assertWritable, loadOwnCourse } from "@/modules/courses/scope";
import { storeUpload } from "@/modules/files/upload";

type Context = { params: Promise<{ courseId: string }> };

// 교수 자료 업로드(ADR 0018 3절). 본문은 파일 바이트 그대로, 이름은 ?name=. 응답의 blob.id를 자료 첨부·문항 그림이 참조한다.
// 이 경로는 proxy의 matcher에서 빠져 있다(Next가 proxy를 지나는 본문을 메모리에 복사하고 10MB에서 자르기 때문, ADR 0019). 그래서 응답의 CSP는 여기서 붙인다.
// 올리기만 하고 저장하지 않은 blob은 24시간 뒤 worker가 정리한다. 강좌 소유 검사는 가드가 한다(남의 강좌에는 올릴 수 없다).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req); // 쿠키로 인증하는 쓰기 요청의 CSRF 이중 방어
  assertWritable(await loadOwnCourse(teacherId, (await params).courseId)); // 읽기 전용 학년도의 강좌에는 올릴 수 없다(409). 본문을 읽기 전에 거른다.
  const blob = await storeUpload(teacherId, req, new URL(req.url).searchParams.get("name"));
  return withApiCsp(jsonNoStore({ blob }, 201));
});
