import { apiRoute } from "@/lib/errors";
import { requireOwner } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { dateField, invalid, onlyKeys, pathId } from "@/modules/courses/input";
import { deleteSchoolYear, previewSchoolYearDates, setSchoolYearDates, setSchoolYearReadOnly } from "@/modules/courses/school-years";

type Context = { params: Promise<{ id: string }> };

// owner만. 본문 `{readOnly}`는 읽기 전용 전환(학년도 종료), `{startsOn, endsOn}`은 날짜 고치기(ADR 0033).
// 날짜는 ?mode=preview(아무것도 쓰지 않고 남은 수업일·하루 상한의 변화만 계산) 또는 ?mode=apply(확정). mode는 반드시 밝힌다.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  const body = await readAuthJson(req);
  const id = pathId((await params).id, "학년도");
  if ("readOnly" in body) {
    onlyKeys(body, ["readOnly"]);
    if (typeof body.readOnly !== "boolean") throw invalid("readOnly는 true 또는 false여야 합니다.");
    return jsonNoStore({ schoolYear: await setSchoolYearReadOnly(teacherId, id, body.readOnly) });
  }
  onlyKeys(body, ["startsOn", "endsOn"]);
  const dates = { startsOn: dateField(body, "startsOn", "시작일"), endsOn: dateField(body, "endsOn", "종료일") };
  const mode = new URL(req.url).searchParams.get("mode");
  if (mode === "preview") return jsonNoStore({ preview: await previewSchoolYearDates(id, dates) });
  if (mode === "apply") return jsonNoStore({ schoolYear: await setSchoolYearDates(teacherId, id, dates) });
  throw invalid("mode는 preview 또는 apply여야 합니다.");
});

export const DELETE = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  await deleteSchoolYear(teacherId, pathId((await params).id, "학년도"));
  return jsonNoStore({ ok: true });
});
