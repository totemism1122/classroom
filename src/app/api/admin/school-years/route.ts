import { apiRoute } from "@/lib/errors";
import { requireOwner, requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { dateField, intField, onlyKeys } from "@/modules/courses/input";
import { createSchoolYear, listSchoolYears } from "@/modules/courses/school-years";

// 학년도 목록: 모든 교사가 읽는다. 생성: owner만(ADR 0014).
export const GET = apiRoute(async () => {
  await requireTeacher();
  return jsonNoStore({ schoolYears: await listSchoolYears() });
});

export const POST = apiRoute(async (req: Request) => {
  const { teacherId } = await requireOwner();
  const body = await readAuthJson(req);
  onlyKeys(body, ["year", "startsOn", "endsOn"]);
  const year = await createSchoolYear(teacherId, {
    year: intField(body, "year", "학년도", 2000, 2100),
    startsOn: dateField(body, "startsOn", "시작일"),
    endsOn: dateField(body, "endsOn", "종료일"),
  });
  return jsonNoStore({ schoolYear: year }, 201);
});
