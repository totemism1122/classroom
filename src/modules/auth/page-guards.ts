import { redirect } from "next/navigation";
import { HttpError } from "@/lib/errors";
import { requireStudent, requireTeacher } from "./guards";

// 서버 컴포넌트(페이지·레이아웃)용 가드. API 라우트는 가드가 던지는 HttpError를 apiRoute가 응답으로 바꾸지만,
// 화면은 로그인 화면으로 보내야 한다. 판정은 guards.ts의 requireStudent/requireTeacher 그대로이고(절대 규칙 1·2),
// 여기서는 HttpError(401·403)만 리다이렉트로 바꾼다. DB 장애 같은 다른 오류는 로그인으로 숨기지 않고 그대로 던진다.
// 레이아웃과 페이지는 서로 독립적으로 렌더되므로 각자 호출해야 한다(레이아웃의 가드는 페이지를 보호하지 않는다).

export const STUDENT_LOGIN_PATH = "/login";
export const TEACHER_LOGIN_PATH = "/admin/login";

export async function requireStudentPage(courseId: string) {
  try {
    return await requireStudent(courseId);
  } catch (error) {
    if (error instanceof HttpError) redirect(STUDENT_LOGIN_PATH);
    throw error;
  }
}

export async function requireTeacherPage() {
  try {
    return await requireTeacher();
  } catch (error) {
    if (error instanceof HttpError) redirect(TEACHER_LOGIN_PATH);
    throw error;
  }
}
