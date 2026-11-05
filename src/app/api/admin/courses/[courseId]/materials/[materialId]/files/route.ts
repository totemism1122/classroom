import { withApiCsp } from "@/lib/csp";
import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { assertSameSiteRequest, isJsonContentType } from "@/modules/auth/request-info";
import { jsonNoStore } from "@/modules/courses/http";
import { pathId } from "@/modules/courses/input";
import { parseAttach, parseOrder } from "@/modules/materials/input";
import { attachBlob, attachLink, reorderFiles, uploadAttachment } from "@/modules/materials/service";

type Context = { params: Promise<{ courseId: string; materialId: string }> };

// 자료에 첨부를 더한다(ADR 0018 2절). 요청 모양으로 세 가지다.
//  - 본문이 파일 바이트(Content-Type이 JSON이 아님), 이름은 ?name=: 받아 저장하고(storeUpload) 같은 요청에서 붙인다. 화면이 쓰는 경로다(붙이지 못한 고아 파일이 남지 않는다).
//  - JSON { url, title? }: 구글 문서·유튜브·Vimeo 링크. 구글 문서는 공개 여부를 HEAD로 확인해 저장한다(비공개여도 저장하고 화면이 경고한다).
//  - JSON { blobId, title? }: 범용 업로드(POST …/files)로 이미 올린 내 파일. 남의 파일은 library-copy로만 가져온다.
// 이 경로는 proxy의 matcher에서 빠져 있다(업로드 본문이 10MB에서 잘리지 않도록, ADR 0019). 그래서 모든 메서드의 성공 응답에 여기서 CSP를 붙인다(오류는 errorResponse가 붙인다).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  assertSameSiteRequest(req); // 쿠키로 인증하는 쓰기 요청의 CSRF 이중 방어(본문을 읽기 전에)
  const { courseId, materialId: rawMaterialId } = await params;
  const materialId = pathId(rawMaterialId, "자료");
  if (!isJsonContentType(req.headers.get("content-type"))) {
    return withApiCsp(jsonNoStore({ file: await uploadAttachment(teacherId, courseId, materialId, req, new URL(req.url).searchParams.get("name")) }, 201));
  }
  const body = parseAttach(await readAuthJson(req));
  const file =
    body.kind === "link" ? await attachLink(teacherId, courseId, materialId, body.url, body.title, now()) : await attachBlob(teacherId, courseId, materialId, body.blobId, body.title);
  return withApiCsp(jsonNoStore({ file }, 201));
});

// 첨부 순서: { order: [첨부 id …] } 이 자료의 첨부를 한 번씩 모두 원하는 순서로.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const order = parseOrder(await readAuthJson(req));
  const { courseId, materialId } = await params;
  return withApiCsp(jsonNoStore({ files: await reorderFiles(teacherId, courseId, pathId(materialId, "자료"), order) }));
});
