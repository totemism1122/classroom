import { apiRoute } from "@/lib/errors";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { requireTeacher } from "@/modules/auth/guards";
import { buildProblemTemplate } from "@/modules/problems/import-xlsx";

type Context = { params: Promise<{ courseId: string; unitId: string }> };

// 문항 일괄 등록 양식(열: 난이도·본문·정답·해설·순서, 예시 행 포함). 내용은 누구에게나 같고 강좌·소단원 데이터를 담지 않는다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  await requireTeacher((await params).courseId);
  const bytes = await buildProblemTemplate();
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": XLSX_CONTENT_TYPE,
      "Content-Disposition": `attachment; filename="problems-template.xlsx"; filename*=UTF-8''${encodeURIComponent("문항-양식.xlsx")}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
