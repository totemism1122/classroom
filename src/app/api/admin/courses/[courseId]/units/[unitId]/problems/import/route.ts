import { apiRoute } from "@/lib/errors";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, pathId } from "@/modules/courses/input";
import { assertSameSiteRequest } from "@/modules/auth/request-info";
import { applyProblemImport, assertImportTarget, previewProblemImport, readProblemImportRequest } from "@/modules/problems/import";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 문항 xlsx 일괄 등록(ADR 0018 이력 #53). ?mode=preview(아무것도 쓰지 않고 등록 계획·행별 오류만 계산) 또는 ?mode=apply(확정). mode는 반드시 밝힌다.
// 본문: xlsx 바이트(Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet) 1MB까지, 최대 100문항.
// apply는 오류 행이 하나라도 있으면 400으로 전체를 거부하고, 모두 비공개 문항으로 한 트랜잭션에서 만든다. 수식 셀과 그림 참조(blob:)는 오류다.
// 1MB라서 proxy를 지나도 10MB 복사 한도에 걸리지 않으므로 matcher 제외는 없다(ADR 0019).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const mode = new URL(req.url).searchParams.get("mode");
  if (mode !== "preview" && mode !== "apply") throw invalid("mode는 preview 또는 apply여야 합니다.");
  assertSameSiteRequest(req);
  const { courseId, unitId } = await params;
  const unit = pathId(unitId, "소단원");
  await assertImportTarget(teacherId, courseId, unit); // 파일을 읽기 전에: 남의 소단원 404, 읽기 전용 학년도 409
  const parsed = await readProblemImportRequest(req);
  return jsonNoStore(
    mode === "preview" ? { mode, ...(await previewProblemImport(teacherId, courseId, unit, parsed)) } : { mode, ...(await applyProblemImport(teacherId, courseId, unit, parsed)) },
  );
});
