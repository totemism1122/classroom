import { apiRoute } from "@/lib/errors";
import { now } from "@/lib/time";
import { requireStudent } from "@/modules/auth/guards";
import { linkedMembers } from "@/modules/auth/linked";
import { jsonNoStore } from "@/modules/courses/http";
import { studentAccess } from "@/modules/access/settings";

type Context = { params: Promise<{ courseId: string }> };

// 이 강좌의 탭별 지금 열림 여부·다음 경계 시각과 시간표 요약(ADR 0024 6절). 시간 밖에도 읽을 수 있다. 시간표는 강좌 설정이고, 과제 마감(`deadlines`)만 세션 학생의 연장을 반영한다.
export const GET = apiRoute(async (_req: Request, { params }: Context) => {
  const { courseId, studentId } = await requireStudent((await params).courseId);
  return jsonNoStore(await studentAccess(courseId, studentId, (await linkedMembers(studentId)).map((m) => m.courseId), now()));
});
