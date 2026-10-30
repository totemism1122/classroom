import { apiRoute } from "@/lib/errors";
import { requireOwner } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { invalid, onlyKeys, pathId } from "@/modules/courses/input";
import { setSchoolYearReadOnly } from "@/modules/courses/school-years";

type Context = { params: Promise<{ id: string }> };

// 읽기 전용 전환(학년도 종료): owner만.
export const PATCH = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireOwner();
  const body = await readAuthJson(req);
  onlyKeys(body, ["readOnly"]);
  if (typeof body.readOnly !== "boolean") throw invalid("readOnly는 true 또는 false여야 합니다.");
  return jsonNoStore({ schoolYear: await setSchoolYearReadOnly(teacherId, pathId((await params).id, "학년도"), body.readOnly) });
});
