import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { storeUpload } from "@/modules/files/upload";

type Context = { params: Promise<{ courseId: string }> };

// 교수 자료 업로드(ADR 0018 3절). 본문은 파일 바이트 그대로, 이름은 ?name=. 응답의 blob.id를 자료 첨부·문항 그림이 참조한다.
// 올리기만 하고 저장하지 않은 blob은 24시간 뒤 worker가 정리한다. 강좌 소유 검사는 가드가 한다(남의 강좌에는 올릴 수 없다).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const blob = await storeUpload(teacherId, req, new URL(req.url).searchParams.get("name"));
  return jsonNoStore({ blob }, 201);
});
