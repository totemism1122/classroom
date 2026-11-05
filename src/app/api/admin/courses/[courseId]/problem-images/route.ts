import { withApiCsp } from "@/lib/csp";
import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { fileResponse } from "@/modules/files/serve";
import { findTeacherPreviewImage, storeProblemImage } from "@/modules/problems/images";

type Context = { params: Promise<{ courseId: string }> };

// 문항 그림 업로드(ADR 0018 2·3절): 본문은 그림 바이트 그대로, 이름은 ?name=, png·jpg·webp 5MiB. 응답은 blobId와 편집기가 삽입할 마크다운.
// 이 경로는 proxy의 matcher에서 빠져 있다(업로드 본문을 proxy가 복사·절단하지 않게, ADR 0019). 그래서 성공·오류 응답의 CSP는 여기서 붙인다(apiRoute의 오류 응답과 withApiCsp).
// 저장하지 않고 둔 그림은 24시간 뒤 worker가 지운다. 문항을 저장할 때 참조를 검증한다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req);
  const image = await storeProblemImage(teacherId, req, new URL(req.url).searchParams.get("name"));
  return withApiCsp(jsonNoStore(image, 201));
});

// 편집기 미리보기의 그림 읽기(ADR 0018 2절, #52): `?blob=<id>`. 저장 전의 그림도 보여야 하므로 문항이 아니라 blob 단위이고,
// 내가 올렸거나 이미 참조 중인 이미지 blob만 내준다(저장 때 참조를 받아 주는 조건과 같다). 그 밖은 404.
// 이 경로는 위 POST와 같아 proxy 제외 목록에 이미 있으므로, 응답의 CSP는 fileResponse(sandbox)와 apiRoute(오류)가 붙인다.
export const GET = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return fileResponse(req, await findTeacherPreviewImage(teacherId, new URL(req.url).searchParams.get("blob") ?? ""));
});
