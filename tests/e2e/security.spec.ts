import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, workerClientIp } from "./support/admin";
import { addStudentsTo, createCourseFor, createStudent, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 보안 점검표(ARCHITECTURE.md 7절) 중 실제 브라우저로 확인할 항목 (이슈 #11). 대응표: docs/security-checklist.md.
// 다른 e2e와 단언이 겹쳐도 된다: 여기는 점검표를 한 파일에서 한눈에 확인하는 자리이고, 각 항목의 세부 경로는 db 시험이 맡는다.
// iPad(1024×768)와 크롬북(1366×768) 두 프로젝트 모두에서 돈다. 쿠키는 로그인 응답의 Set-Cookie만 쓴다(addCookies 없음, ADR 0011).

// 교사·학생 로그인(Argon2id)이 이어지는 시험이라 기본 30초로는 모자란다.
test.describe.configure({ timeout: 150_000 });

const SESSION = "__Host-classroom_session";
const DID = "__Host-classroom_did";
const STUDENT_SESSION_SECONDS = 12 * 3600;
const TEACHER_SESSION_SECONDS = 8 * 3600;
const DID_SECONDS = 365 * 24 * 3600;
const YEAR = 2092;
const suffix = () => crypto.randomUUID().slice(0, 6);
const root = join(import.meta.dirname, "..", "..");

const loginStudent = (page: Page, code: string) => pageFetch(page, "/api/auth/student", { method: "POST", body: { code } });
const errorCodeOf = (body: unknown) => (body as { error: { code: string } }).error.code;

// 학생 쪽 데이터를 DB에서 직접 읽는다(화면·API가 아니라 실제로 바뀌지 않았음을 본다).
async function snapshotCourse(courseId: string): Promise<string> {
  const db = createTestDb();
  try {
    const course = await db.course.findUniqueOrThrow({ where: { id: courseId } });
    const students = await db.student.findMany({ where: { courseId }, orderBy: { number: "asc" } });
    return JSON.stringify({ course, students });
  } finally {
    await db.$disconnect();
  }
}

async function studentIdOf(courseId: string, number: number): Promise<string> {
  const db = createTestDb();
  try {
    return (await db.student.findFirstOrThrow({ where: { courseId, number } })).id;
  } finally {
    await db.$disconnect();
  }
}

// ---------------------------------------------------------------------------------------------
test("쿠키 속성: 학생·교사 세션과 기기 키 쿠키는 __Host-·HttpOnly·Secure·Path=/이고 만료가 정해진 길이다", async ({ browser, baseURL, browserName }, testInfo) => {
  const student = await createStudent();
  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const page = await guest.newPage();
    // 직접 만든 컨텍스트도 프로젝트의 화면 크기를 따른다(관문 규칙: iPad 1024×768, 크롬북 1366×768)
    expect(page.viewportSize()).toEqual(testInfo.project.name === "ipad" ? { width: 1024, height: 768 } : { width: 1366, height: 768 });
    await page.goto("/");
    const before = Date.now() / 1000;
    expect((await loginStudent(page, student.code)).status).toBe(200);
    const cookies = await guest.cookies();
    const session = cookies.find((c) => c.name === SESSION)!;
    const did = cookies.find((c) => c.name === DID)!;
    for (const [cookie, seconds] of [[session, STUDENT_SESSION_SECONDS], [did, DID_SECONDS]] as const) {
      expect(cookie, "쿠키가 저장되어야 한다").toBeDefined();
      expect(cookie.name.startsWith("__Host-")).toBe(true);
      expect(cookie).toMatchObject({ httpOnly: true, secure: true, path: "/" });
      expect(cookie.domain.startsWith("."), "Domain 속성이 없는 호스트 쿠키").toBe(false);
      expect(Math.abs(cookie.expires - (before + seconds)), cookie.name).toBeLessThan(120);
      // Playwright WebKit은 Lax 쿠키를 "None"으로 보고하므로 SameSite는 chromium에서만 단언한다(remember.spec 선례). 서버가 보내는 속성은 tests/db/student-login.test.ts가 고정한다.
      if (browserName === "chromium") expect(cookie.sameSite, cookie.name).toBe("Lax");
    }
    expect(await page.evaluate(() => document.cookie)).toBe(""); // HttpOnly: 페이지 스크립트에는 하나도 보이지 않는다
  } finally {
    await guest.close();
  }

  // 교사 세션
  const teacher = await createTeacherAccount("active");
  const context = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo, 2));
  try {
    const page = await context.newPage();
    const started = Date.now() / 1000;
    await loginAsTeacher(page, teacher);
    const cookie = (await context.cookies()).find((c) => c.name === SESSION)!;
    expect(cookie.name.startsWith("__Host-")).toBe(true);
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, path: "/" });
    expect(cookie.domain.startsWith(".")).toBe(false);
    expect(Math.abs(cookie.expires - (started + TEACHER_SESSION_SECONDS))).toBeLessThan(180); // 로그인(Argon2id)에 걸린 시간만큼 어긋날 수 있다
    if (browserName === "chromium") expect(cookie.sameSite).toBe("Lax");
    expect(await page.evaluate(() => document.cookie)).toBe("");
    // "이 기기 기억"을 켜지 않았으므로 교사 신뢰 표시는 없다(ADR 0017)
    expect((await context.cookies()).map((c) => c.name).filter((n) => n.startsWith("__Host-classroom_trusted"))).toEqual([]);
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------------------------
// 관리자 라우트 핸들러를 파일에서 모은다(src/app/api/admin과 화면 폴더 src/app/admin 아래의 route 파일, 후자는 지금 0개).
// 새 라우트가 생기면 이 시험이 자동으로 같은 기준을 적용한다. (group) 폴더는 주소에 나타나지 않는다.
type AdminRoute = { method: string; path: string };
function adminRoutes(uuid: string): AdminRoute[] {
  const app = join(root, "src", "app");
  const files = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) return files(path);
          return /^route\.(ts|tsx|js|jsx|mjs)$/.test(name) ? [path] : [];
        })
      : [];
  return ["api/admin", "admin"].flatMap((top) =>
    files(join(app, top)).flatMap((file) => {
      const segments = file.slice(app.length + 1).split(/[\\/]/).slice(0, -1).filter((segment) => !/^\(.*\)$/.test(segment));
      const path = "/" + segments.join("/").replace(/\[[A-Za-z]+\]/g, uuid);
      const methods = [...readFileSync(file, "utf8").matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
      return methods.map((method) => ({ method, path }));
    }),
  );
}

test("admin 라우트: 세션이 없으면 401, 학생 세션이면 403이다 (모든 관리자 API 라우트와 메서드)", async ({ browser, baseURL }, testInfo) => {
  const routes = adminRoutes(crypto.randomUUID());
  expect(routes.length, "route 파일을 찾지 못했다").toBeGreaterThanOrEqual(20);
  const student = await createStudent();
  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const page = await guest.newPage();
    await page.goto("/");
    const send = (route: AdminRoute) => pageFetch(page, route.path, { method: route.method, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} });

    for (const route of routes) {
      const res = await send(route);
      expect(res.status, `${route.method} ${route.path} 무세션`).toBe(401);
      expect(errorCodeOf(res.body), `${route.method} ${route.path} 무세션`).toBe("unauthorized");
    }

    expect((await loginStudent(page, student.code)).status).toBe(200);
    for (const route of routes) {
      const res = await send(route);
      expect(res.status, `${route.method} ${route.path} 학생`).toBe(403);
      expect(errorCodeOf(res.body), `${route.method} ${route.path} 학생`).toBe("forbidden");
    }
  } finally {
    await guest.close();
  }
});

// ---------------------------------------------------------------------------------------------
test("다른 학생·다른 강좌: 학생 세션은 자기 정보만 보고, 다른 강좌 주소는 자기 강좌로 돌아오며 교사용 강좌 API는 403이다", async ({ browser, baseURL }, testInfo) => {
  const one = await createStudent("remember");
  const two = await createStudent("no-remember");
  expect(one.courseId).not.toBe(two.courseId);
  const contexts = await Promise.all([newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo)), newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo))]);
  try {
    const [pageOne, pageTwo] = await Promise.all(contexts.map((c) => c.newPage()));
    await Promise.all([pageOne.goto("/"), pageTwo.goto("/")]);
    expect((await loginStudent(pageOne, one.code)).status).toBe(200);
    expect((await loginStudent(pageTwo, two.code)).status).toBe(200);

    // 같은 서버, 서로 다른 세션: 각자 자기 번호·이름·강좌만 받는다
    for (const [page, own, other] of [[pageOne, one, two], [pageTwo, two, one]] as const) {
      const me = await pageFetch(page, "/api/me");
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({ student: { number: own.number, name: own.name } });
      const text = JSON.stringify(me.body);
      expect(text).not.toContain(other.name);
      expect(text).not.toContain(other.courseId);
    }

    // 다른 강좌의 학생 홈 주소: 보호 페이지는 로그인으로 보내고, 이미 로그인한 학생은 자기 강좌 홈으로 돌아온다
    await pageOne.goto(`/courses/${two.courseId}`);
    await pageOne.waitForURL(`**/courses/${one.courseId}?notice=signed-in`);
    expect(await pageOne.locator("body").innerText()).not.toContain(two.name);

    // 교사용 강좌 API는 학생 세션에게 어느 강좌든 403이다(자기 강좌·남의 강좌 구분 없음)
    for (const courseId of [one.courseId, two.courseId]) {
      for (const path of [`/api/admin/courses/${courseId}`, `/api/admin/courses/${courseId}/students`, `/api/admin/courses/${courseId}/login-lock`]) {
        expect((await pageFetch(pageOne, path)).status, path).toBe(403);
      }
    }
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});

// ---------------------------------------------------------------------------------------------
test("코드 연속 실패: 처음 쓰는 기기는 실패 6번 뒤 7번째 시도가 429이고 올바른 코드도 막히지만, 다른 기기는 들어간다 (ADR 0012)", async ({ browser, baseURL }, testInfo) => {
  const student = await createStudent();
  const ip = workerClientIp(testInfo); // 같은 IP의 다른 기기는 영향이 없음을 보려고 IP는 둘이 같다
  const device = await newGuestContext(browser, baseURL!, testInfo, ip);
  const other = await newGuestContext(browser, baseURL!, testInfo, ip);
  try {
    const page = await device.newPage();
    await page.goto("/");
    // 첫 응답이 기기 키(did)를 내려주므로 첫 실패는 기기 행에 세어지지 않는다. 틀린 코드는 형식만 맞으면 된다.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await loginStudent(page, "ZZZZ2222");
      statuses.push(res.status);
      if (res.status === 401) expect(errorCodeOf(res.body)).toBe("invalid_code");
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 401]);

    const seventh = await loginStudent(page, "ZZZZ2223");
    expect(seventh.status).toBe(429);
    expect(errorCodeOf(seventh.body)).toBe("too_many_attempts");
    expect(Number(seventh.headers["retry-after"])).toBeGreaterThan(0);

    const correct = await loginStudent(page, student.code); // 올바른 코드도 잠긴 기기에서는 429
    expect(correct.status).toBe(429);
    expect((await pageFetch(page, "/api/me")).status).toBe(401);

    // 잠금은 기기 단위다: 같은 IP의 처음 보는 다른 기기는 올바른 코드로 들어간다
    const otherPage = await other.newPage();
    await otherPage.goto("/");
    expect((await loginStudent(otherPage, student.code)).status).toBe(200);
  } finally {
    await device.close();
    await other.close();
  }
});

// ---------------------------------------------------------------------------------------------
test("재발급 후 구 코드 불가: 구 코드는 로그인되지 않고 열려 있던 구 세션도 끊기며 새 코드만 들어간다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [issued] = await addStudentsTo(course.id, [1]);
  const ip = workerClientIp(testInfo, 3);
  const [open, again, fresh] = await Promise.all([0, 1, 2].map(() => newGuestContext(browser, baseURL!, testInfo, ip)));
  try {
    const openPage = await open.newPage();
    await openPage.goto("/");
    expect((await loginStudent(openPage, issued.code)).status).toBe(200); // 재발급 전에 열어 둔 세션
    expect((await pageFetch(openPage, "/api/me")).status).toBe(200);

    await loginAsTeacher(page, teacher);
    const list = await pageFetch(page, `/api/admin/courses/${course.id}/students`);
    expect(list.status).toBe(200);
    const studentId = (list.body as { students: { id: string; number: number }[] }).students.find((s) => s.number === 1)!.id;
    const reissue = await pageFetch(page, `/api/admin/courses/${course.id}/students/${studentId}/reissue`, { method: "POST" });
    expect(reissue.status).toBe(200);
    const newCode = (reissue.body as { code: string }).code;
    expect(newCode).not.toBe(issued.code);

    expect((await pageFetch(openPage, "/api/me")).status).toBe(401); // 구 세션도 끊긴다

    const againPage = await again.newPage();
    await againPage.goto("/");
    const stale = await loginStudent(againPage, issued.code);
    expect(stale.status).toBe(401);
    expect(errorCodeOf(stale.body)).toBe("invalid_code");

    const freshPage = await fresh.newPage();
    await freshPage.goto("/");
    expect((await loginStudent(freshPage, newCode)).status).toBe(200);
    expect((await pageFetch(freshPage, "/api/me")).status).toBe(200);
  } finally {
    await Promise.all([open.close(), again.close(), fresh.close()]);
  }
});

// ---------------------------------------------------------------------------------------------
test("교사 간 격리: 교사 B가 교사 A의 강좌 화면 URL을 열면 403 화면이고, 학생·강좌 API는 모두 403이며 A의 데이터는 그대로다", async ({ page }) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const marker = suffix();
  const courseA = await createCourseFor(teacherA.id, yearId, { subject: `A전용${marker}` });
  const courseB = await createCourseFor(teacherB.id, yearId, { subject: `B전용${marker}` });
  const [studentA] = await addStudentsTo(courseA.id, [41, 42]);
  const studentId = await studentIdOf(courseA.id, studentA.number);
  const before = await snapshotCourse(courseA.id);

  await loginAsTeacher(page, teacherB);

  // 화면: 로그인 화면이 아니라 403 화면이고, A의 강좌·학생 정보는 하나도 보이지 않는다. B 자신의 강좌 화면은 열린다.
  const own = await page.goto(`/admin/courses/${courseB.id}/students`);
  expect(own!.status()).toBe(200);
  const response = await page.goto(`/admin/courses/${courseA.id}/students`);
  expect(response!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/admin/courses/${courseA.id}/students`);
  const text = await page.locator("body").innerText();
  expect(text).not.toContain(`A전용${marker}`);
  expect(text).not.toContain(studentA.name);

  // API: 이슈 #11이 나열한 대상(강좌 상세·수정, 명단 조회, 학생 수정·재발급·이동, 일괄 발급·명단 반영) + 삭제·학생 추가·잠금 확인·해제
  const course = `/api/admin/courses/${courseA.id}`;
  const student = `${course}/students/${studentId}`;
  const calls: { name: string; method: string; path: string; body?: unknown }[] = [
    { name: "강좌 상세", method: "GET", path: course },
    { name: "강좌 수정", method: "PATCH", path: course, body: { subject: "침입" } },
    { name: "강좌 삭제", method: "DELETE", path: course },
    { name: "명단 조회", method: "GET", path: `${course}/students` },
    { name: "학생 추가", method: "POST", path: `${course}/students`, body: { number: 60, name: "침입" } },
    { name: "일괄 발급", method: "POST", path: `${course}/students/slots`, body: { count: 5 } },
    { name: "명단 미리보기", method: "POST", path: `${course}/students/roster?mode=preview`, body: { text: "41\t침입" } },
    { name: "명단 반영", method: "POST", path: `${course}/students/roster?mode=apply`, body: { text: "41\t침입" } },
    { name: "학생 이름 수정", method: "PATCH", path: student, body: { name: "침입" } },
    { name: "학생 비활성화", method: "PATCH", path: student, body: { status: "inactive" } },
    { name: "코드 재발급", method: "POST", path: `${student}/reissue` },
    { name: "학생 이동", method: "POST", path: `${student}/move`, body: { targetCourseId: courseB.id } },
    { name: "로그인 잠금 확인", method: "GET", path: `${course}/login-lock` },
    { name: "로그인 잠금 해제", method: "POST", path: `${course}/login-lock/release` },
  ];
  for (const call of calls) {
    const res = await pageFetch(page, call.path, { method: call.method, body: call.body });
    expect(res.status, call.name).toBe(403);
    expect(errorCodeOf(res.body), call.name).toBe("forbidden");
    const dump = JSON.stringify(res.body);
    expect(dump, call.name).not.toContain(`A전용${marker}`);
    expect(dump, call.name).not.toContain(studentA.name);
  }
  expect(await snapshotCourse(courseA.id)).toBe(before);
  // 이동 시도의 반대쪽도 그대로다: B의 강좌에는 A의 학생이 들어오지 않았다
  expect(await snapshotCourse(courseB.id)).not.toContain(studentA.name);
});

// ---------------------------------------------------------------------------------------------
test("교사 간 격리: 목록 API(강좌 목록·내 정보)에는 다른 교사의 강좌·학생이 섞이지 않는다", async ({ page }) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const marker = suffix();
  const courseA = await createCourseFor(teacherA.id, yearId, { subject: `A전용${marker}`, classNo: 2 });
  const courseB = await createCourseFor(teacherB.id, yearId, { subject: `B전용${marker}`, classNo: 3 });
  await addStudentsTo(courseA.id, [41, 42]);
  await addStudentsTo(courseB.id, [51]);

  await loginAsTeacher(page, teacherB);

  const list = await pageFetch(page, "/api/admin/courses");
  expect(list.status).toBe(200);
  expect((list.body as { courses: { id: string }[] }).courses.map((c) => c.id)).toEqual([courseB.id]);
  expect(JSON.stringify(list.body)).not.toContain(courseA.id);
  expect(JSON.stringify(list.body)).not.toContain(`A전용${marker}`);

  const me = await pageFetch(page, "/api/admin/me");
  expect(me.status).toBe(200);
  expect(JSON.stringify(me.body)).toContain(courseB.id);
  expect(JSON.stringify(me.body)).not.toContain(courseA.id);
  expect(JSON.stringify(me.body)).not.toContain(`A전용${marker}`);

  const students = await pageFetch(page, `/api/admin/courses/${courseB.id}/students`);
  expect(students.status).toBe(200);
  expect((students.body as { students: { number: number }[] }).students.map((s) => s.number)).toEqual([51]);

  // 화면 목록도 같다
  await page.goto("/admin/courses");
  await expect(page.getByRole("row", { name: new RegExp(`B전용${marker}`) })).toBeVisible();
  await expect(page.getByText(`A전용${marker}`)).toHaveCount(0);
});
