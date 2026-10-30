import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { intField, invalid, onlyKeys } from "@/modules/courses/input";
import { checkName, MAX_STUDENT_NUMBER, MIN_STUDENT_NUMBER } from "@/modules/courses/roster-parse";
import { createStudent, listStudents } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string }> };

// 명단. 코드(해시 포함)는 내보내지 않는다 - 평문은 발급·재발급 응답에만 있고 뒷자리 표시도 하지 않는다(ADR 0008).
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  return jsonNoStore({ students: await listStudents(teacherId, (await params).courseId) });
});

// 학생 한 명 추가(+ 코드 발급). 이름은 생략할 수 있다(번호 슬롯).
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["number", "name"]);
  let name: string | null = null;
  if (body.name !== undefined && body.name !== null) {
    const checked = typeof body.name === "string" ? checkName(body.name) : { error: "이름은 글자여야 합니다." };
    if ("error" in checked) throw invalid(checked.error);
    name = checked.name;
  }
  const number = intField(body, "number", "번호", MIN_STUDENT_NUMBER, MAX_STUDENT_NUMBER);
  return jsonNoStore(await createStudent(teacherId, (await params).courseId, { number, name }, now()), 201);
});
