import { forbidden, redirect } from "next/navigation";
import { HttpError } from "@/lib/errors";
import { requireOwner, requireStudent, requireTeacher } from "./guards";

// 서버 컴포넌트(페이지·레이아웃)용 가드. API 라우트는 가드가 던지는 HttpError를 apiRoute가 응답으로 바꾸지만,
// 화면은 로그인 화면으로 보내야 한다. 판정은 guards.ts의 requireStudent/requireTeacher 그대로이고(절대 규칙 1·2),
// 여기서는 "로그인이 필요하다(401)·권한이 없다(403)"만 리다이렉트로 바꾼다. 그 밖의 오류(DB 장애, 503 등)는 로그인으로 숨기지 않고 그대로 던진다.
// 레이아웃과 페이지는 서로 독립적으로 렌더되므로 각자 호출해야 한다(레이아웃의 가드는 페이지를 보호하지 않는다).
// 이 규칙은 tests/unit/page-guards-static.test.ts가 강제한다(ADR 0015).

export const STUDENT_LOGIN_PATH = "/login";
export const TEACHER_LOGIN_PATH = "/admin/login";

const isAuthDenied = (error: unknown): boolean => error instanceof HttpError && (error.status === 401 || error.status === 403);

export async function requireStudentPage(courseId: string) {
  try {
    return await requireStudent(courseId);
  } catch (error) {
    if (isAuthDenied(error)) redirect(STUDENT_LOGIN_PATH);
    throw error;
  }
}

export async function requireTeacherPage() {
  try {
    return await requireTeacher();
  } catch (error) {
    if (isAuthDenied(error)) redirect(TEACHER_LOGIN_PATH);
    throw error;
  }
}

/**
 * 교사 세션은 있지만 이 화면의 권한이 없을 때(남의 강좌, owner 아님)는 로그인으로 보내지 않고 403 안내 화면을 보여 준다(ADR 0016).
 * 교사 세션이 아닌 경우(무세션·학생·임시 비밀번호 교체 전·비활성)는 먼저 requireTeacherPage()가 로그인으로 보낸다.
 */
async function requireTeacherScope<T>(guard: () => Promise<T>): Promise<T> {
  await requireTeacherPage();
  try {
    return await guard();
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) forbidden();
    if (isAuthDenied(error)) redirect(TEACHER_LOGIN_PATH); // 두 호출 사이에 세션이 끝난 경우(401)
    throw error;
  }
}

/** 내 강좌 화면용: requireTeacher(courseId). 남의 강좌·없는 강좌·형식 오류는 같은 403 화면이다. */
export const requireCoursePage = (courseId: string) => requireTeacherScope(() => requireTeacher(courseId));

/** owner 전용 화면용: requireOwner(). teacher 역할은 403 화면이다. */
export const requireOwnerPage = () => requireTeacherScope(() => requireOwner());

/**
 * 학생 로그인 화면용: 이미 유효한 학생 세션이 있으면 자기 강좌 홈으로 보낸다(`?notice=signed-in`: 공용 기기에서 앞 학생이 남긴 세션일 수 있어 강좌 홈이 "내가 아니에요"를 보여 준다). 세션이 없거나 학생이 아니면(교사 세션 포함) 그대로 둔다.
 * 새 API 없이 requireStudent()(강좌 id 없이 역할·세션만 검사)를 그대로 쓴다.
 */
export async function redirectSignedInStudent(): Promise<void> {
  let courseId: string;
  try {
    ({ courseId } = await requireStudent());
  } catch (error) {
    if (isAuthDenied(error)) return;
    throw error;
  }
  redirect(`/courses/${encodeURIComponent(courseId)}?notice=signed-in`);
}
