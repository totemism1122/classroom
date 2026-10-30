import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireTeacher } from "@/modules/auth/guards";
import { readAuthJson } from "@/modules/auth/auth-request";
import { jsonNoStore } from "@/modules/courses/http";
import { intField, onlyKeys } from "@/modules/courses/input";
import { MAX_STUDENT_NUMBER } from "@/modules/courses/roster-parse";
import { issueSlots } from "@/modules/courses/students";

type Context = { params: Promise<{ courseId: string }> };

// 인원 수 N으로 번호 1~N 슬롯 선발급(ADR 0007). 이미 있는 번호는 그대로 두고 existing으로 알린다. 코드 평문은 이 응답에만 있다.
export const POST = apiRoute(async (req: Request, { params }: Context) => {
  const { teacherId } = await requireTeacher((await params).courseId);
  const body = await readAuthJson(req);
  onlyKeys(body, ["count"]);
  const count = intField(body, "count", "인원 수", 1, MAX_STUDENT_NUMBER);
  return jsonNoStore(await issueSlots(teacherId, (await params).courseId, count, now()), 201);
});
