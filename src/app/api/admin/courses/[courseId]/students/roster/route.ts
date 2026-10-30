import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid } from "@/modules/courses/input";
import { applyRoster, previewRoster, readRosterRequest } from "@/modules/courses/roster";

type Context = { params: Promise<{ courseId: string }> };

// 명단 반영. ?mode=preview(아무것도 쓰지 않고 바뀔 내용만 계산) 또는 ?mode=apply(확정). mode는 반드시 밝힌다.
// 본문: application/json {"text": "..."}(붙여넣기) 또는 xlsx 바이트(Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet). 1MB까지.
// 기존 번호는 이름만 갱신(코드 불변), 새 번호는 행 + 코드(평문은 apply 응답에만), 명단에 없는 번호는 missing으로 보고만 한다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const mode = new URL(req.url).searchParams.get("mode");
  if (mode !== "preview" && mode !== "apply") throw invalid("mode는 preview 또는 apply여야 합니다.");
  const parsed = await readRosterRequest(req);
  const courseId = (await params).courseId;
  return jsonNoStore(
    mode === "preview"
      ? { mode, ...(await previewRoster(teacherId, courseId, parsed)) }
      : { mode, ...(await applyRoster(teacherId, courseId, parsed, now())) },
  );
});
