import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addDays, toDateColumn, toTimeColumn, today } from "@/lib/time";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, workerClientIp } from "./support/admin";
import { exclusiveAiGlobal } from "./support/ai-e2e";
import { hydrated, watchViolations } from "./support/csp-watch";
import { addStudentsTo, createCourseFor, createStudent, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";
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
// 라우트 핸들러를 파일에서 모은다(src/app/<top> 아래의 route 파일). 새 라우트가 생기면 이 시험들이 자동으로 같은 기준을 적용한다. (group) 폴더는 주소에 나타나지 않는다.
// 관리자: src/app/api/admin과 화면 폴더 src/app/admin(후자는 지금 route 파일 0개). 학생: src/app/api/courses. [param]은 valueOf(param 이름)로 바꾼다.
type ApiRoute = { method: string; path: string };
function routesUnder(tops: string[], valueOf: (param: string) => string): ApiRoute[] {
  const app = join(root, "src", "app");
  const files = (dir: string): string[] =>
    existsSync(dir)
      ? readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) return files(path);
          return /^route\.(ts|tsx|js|jsx|mjs)$/.test(name) ? [path] : [];
        })
      : [];
  return tops.flatMap((top) =>
    files(join(app, top)).flatMap((file) => {
      const segments = file.slice(app.length + 1).split(/[\\/]/).slice(0, -1).filter((segment) => !/^\(.*\)$/.test(segment));
      const path = "/" + segments.join("/").replace(/\[([A-Za-z]+)\]/g, (_, param: string) => valueOf(param));
      const methods = [...readFileSync(file, "utf8").matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]);
      return methods.map((method) => ({ method, path }));
    }),
  );
}
const adminRoutes = (uuid: string): ApiRoute[] => routesUnder(["api/admin", "admin"], () => uuid);

test("admin 라우트: 세션이 없으면 401, 학생 세션이면 403이다 (모든 관리자 API 라우트와 메서드)", async ({ browser, baseURL }, testInfo) => {
  const routes = adminRoutes(crypto.randomUUID());
  expect(routes.length, "route 파일을 찾지 못했다").toBeGreaterThanOrEqual(20);
  const student = await createStudent();
  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const page = await guest.newPage();
    await page.goto("/");
    const send = (route: ApiRoute) => pageFetch(page, route.path, { method: route.method, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} });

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

// =============================================================================================
// 2단계 관문(이슈 #57): ARCHITECTURE.md 7절 [2] 항목 중 브라우저로 확인할 것. 이미 다른 spec이 확인하는 것은 여기서 되풀이하지 않고 docs/security-checklist.md가 가리킨다:
// 업로드 49MiB·응답 CSP(files.spec), 업로드 화면(admin-materials.spec), 라이브러리 복사 시연(admin-library.spec), CSP(csp.spec), 학생 자료 화면의 타 강좌·미공개 주소(student-materials.spec), 캡처 억제·워터마크(student-problems.spec).
// 여기에 더한 것: 학생 API 전체의 401/403, 파일 URL의 강좌 소속·공개 검사, 업로드 허용 목록·경로 조작, 마크다운 sanitize의 실제 렌더, 교사 간 읽기 허용·수정 403, 열람 기록의 학생 간 403.

const FILE_CSP = "sandbox; default-src 'none'";
const samplePdf = () => readFileSync(join(root, "tests", "fixtures", "files", "sample.pdf"));
const fixtureBytes = (name: string) => readFileSync(join(root, "tests", "fixtures", "files", name));

/** 교사 세션의 page로 쓰기 요청을 보낸다(같은 출처 Origin을 붙인다). */
function teacherApi(page: Page) {
  const origin = new URL(page.url()).origin;
  return {
    send: (method: "POST" | "PATCH" | "DELETE", path: string, data?: unknown) => page.request.fetch(path, { method, data, headers: { origin } }),
    upload: (path: string, name: string, bytes: Buffer) =>
      page.request.post(`${path}?name=${encodeURIComponent(name)}`, { data: bytes, headers: { origin, "content-type": "application/octet-stream" } }),
  };
}

/** 자료 하나를 교사 API로 만든다. pdf를 붙이고 published면 공개한다. */
async function seedPdfMaterial(page: Page, courseId: string, title: string, published: boolean, bodyMd = ""): Promise<{ materialId: string; fileId: string }> {
  const api = teacherApi(page);
  const created = await api.send("POST", `/api/admin/courses/${courseId}/materials`, { category: "document", title, bodyMd, pinned: false, published: false });
  expect(created.status(), await created.text()).toBe(201);
  const materialId = ((await created.json()) as { material: { id: string } }).material.id;
  const attached = await api.upload(`/api/admin/courses/${courseId}/materials/${materialId}/files`, "자료.pdf", samplePdf());
  expect(attached.status(), await attached.text()).toBe(201);
  const fileId = ((await attached.json()) as { file: { id: string } }).file.id;
  if (published) expect((await api.send("PATCH", `/api/admin/courses/${courseId}/materials/${materialId}`, { published: true })).status()).toBe(200);
  return { materialId, fileId };
}

// ---------------------------------------------------------------------------------------------
test("[2] 학생용 API 전체(src/app/api/courses): 무세션 401, 교사 세션 403, 다른 강좌 학생 403이다 (열람 기록·정답·자료·파일·그림 포함)", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const outsider = await createStudent(); // 다른 강좌(다른 교사)의 학생
  expect(outsider.courseId).not.toBe(course.id);
  const uuid = crypto.randomUUID();
  const routes = routesUnder(["api/courses"], (param) => (param === "courseId" ? course.id : uuid));
  expect(routes.length, "route 파일을 찾지 못했다").toBeGreaterThanOrEqual(8);
  for (const required of [/\/files\/[^/]+$/, /\/materials$/, /\/problems\/[^/]+\/view$/, /\/problems\/[^/]+\/answer$/, /\/problems\/[^/]+\/images\/[^/]+$/]) {
    expect(routes.some((route) => required.test(route.path)), `${required} 라우트가 목록에 있어야 한다`).toBe(true);
  }
  const send = (target: Page, route: ApiRoute) => pageFetch(target, route.path, { method: route.method, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} });
  const expectAll = async (target: Page, status: number, who: string, code: string) => {
    for (const route of routes) {
      const res = await send(target, route);
      expect(res.status, `${route.method} ${route.path} ${who}`).toBe(status);
      expect(errorCodeOf(res.body), `${route.method} ${route.path} ${who}`).toBe(code);
    }
  };

  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto("/");
    await expectAll(guestPage, 401, "무세션", "unauthorized");
    expect((await loginStudent(guestPage, outsider.code)).status).toBe(200);
    await expectAll(guestPage, 403, "다른 강좌 학생", "forbidden");
  } finally {
    await guest.close();
  }

  await loginAsTeacher(page, teacher); // 교사는 자기 강좌 주소여도 학생용 라우트에서는 403이다
  await expectAll(page, 403, "교사 세션", "forbidden");
});

// ---------------------------------------------------------------------------------------------
test("[2] 파일 응답의 강좌 소속·공개 검사: 공개된 내 강좌 자료만 200이고, 미공개·남의 강좌·무세션·학생의 교사용 경로는 막힌다", async ({ page, browser, baseURL }, testInfo) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const courseA = await createCourseFor(teacherA.id, yearId);
  const courseB = await createCourseFor(teacherB.id, yearId);
  const [studentA] = await addStudentsTo(courseA.id, [1]);
  const [studentB] = await addStudentsTo(courseB.id, [1]);
  await loginAsTeacher(page, teacherA);
  const open = await seedPdfMaterial(page, courseA.id, "공개 자료", true);
  const hidden = await seedPdfMaterial(page, courseA.id, "미공개 자료", false);

  const [contextA, contextB, anonymous] = await Promise.all([1, 2, 3].map((slot) => newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo, slot))));
  try {
    const [pageA, pageB, pageAnon] = await Promise.all([contextA, contextB, anonymous].map((context) => context.newPage()));
    await Promise.all([pageA.goto("/"), pageB.goto("/"), pageAnon.goto("/")]);
    expect((await loginStudent(pageA, studentA.code)).status).toBe(200);
    expect((await loginStudent(pageB, studentB.code)).status).toBe(200);

    // 양성 대조: 내 강좌의 공개 자료 파일은 받는다. 응답은 서버가 판정한 pdf이고 파일용 CSP(sandbox) 하나뿐이다.
    const ok = await pageA.request.get(`/api/courses/${courseA.id}/files/${open.fileId}`);
    expect(ok.status()).toBe(200);
    expect(ok.headers()["content-type"]).toBe("application/pdf");
    expect(ok.headers()["x-content-type-options"]).toBe("nosniff");
    expect(ok.headersArray().filter((h) => h.name.toLowerCase() === "content-security-policy").map((h) => h.value)).toEqual([FILE_CSP]);
    expect((await ok.body()).subarray(0, 5).toString()).toBe("%PDF-");

    // 같은 강좌의 미공개 자료 파일
    expect((await pageA.request.get(`/api/courses/${courseA.id}/files/${hidden.fileId}`)).status()).toBe(403);
    // 남의 강좌 학생: 그 강좌 주소로도, 자기 강좌 주소에 남의 파일 id를 넣어도 403
    for (const path of [`/api/courses/${courseA.id}/files/${open.fileId}`, `/api/courses/${courseB.id}/files/${open.fileId}`]) {
      const res = await pageB.request.get(path);
      expect(res.status(), path).toBe(403);
      expect((await res.body()).subarray(0, 5).toString(), path).not.toBe("%PDF-");
    }
    // 무세션
    expect((await pageAnon.request.get(`/api/courses/${courseA.id}/files/${open.fileId}`)).status()).toBe(401);
    // 학생은 교사용 파일·자료·라이브러리 경로를 읽을 수 없다
    for (const path of [`/api/admin/files/${open.fileId}`, `/api/admin/courses/${courseA.id}/materials/${open.materialId}`, `/api/admin/library`, `/api/admin/library/materials/${open.materialId}`]) {
      expect((await pageA.request.get(path)).status(), path).toBe(403);
    }
  } finally {
    await Promise.all([contextA.close(), contextB.close(), anonymous.close()]);
  }
});

// ---------------------------------------------------------------------------------------------
test("[2] 업로드 허용 목록·경로 조작: 허용 밖 확장자와 위장 파일은 415이고, 경로가 섞인 파일 이름과 파일 id는 저장 경로를 바꾸지 못한다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const api = teacherApi(page);
  const upload = (name: string, bytes: Buffer) => api.upload(`/api/admin/courses/${course.id}/files`, name, bytes);

  // blob 행은 이 시험의 교사가 올린 것만 센다(fullyParallel에서 다른 worker의 업로드와 섞이지 않는다).
  const db = createTestDb();
  const mine = () => db.fileBlob.count({ where: { createdByTeacherId: teacher.id } });
  expect(await mine()).toBe(0);

  // 허용 밖 확장자와 확장자 위장(내용이 이름과 다르다)은 415이고 행을 남기지 않는다.
  for (const [name, bytes] of [
    ["page.html", Buffer.from("<script>alert(1)</script>")],
    ["image.svg", Buffer.from("<svg onload=alert(1)/>")],
    ["run.exe", Buffer.from("MZ")],
    ["noext", samplePdf()],
    ["html-as.pdf", fixtureBytes("html-as.pdf")],
    ["png-as.pdf", fixtureBytes("png-as.pdf")],
    ["text-as.png", fixtureBytes("text-as.png")],
  ] as const) {
    expect((await upload(name, bytes)).status(), name).toBe(415);
  }
  try {
    expect(await mine(), "거부된 일곱 건은 행을 남기지 않았다").toBe(0);
    // 경로가 섞인 이름: 201이어도 저장 키는 서버가 만든 것이고 표시용 이름에는 경로 구분자가 없다
    const stored: { id: string; name: string }[] = [];
    for (const name of ["../../evil.pdf", "..\\..\\evil.pdf", "/etc/passwd.pdf", "C:\\Windows\\x.pdf"]) {
      const res = await upload(name, samplePdf());
      expect(res.status(), name).toBe(201);
      const { blob } = (await res.json()) as { blob: { id: string; name: string } };
      expect(blob.name, name).not.toMatch(/[/\\]/);
      stored.push(blob);
    }
    const rows = await db.fileBlob.findMany({ where: { id: { in: stored.map((blob) => blob.id) } } });
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.storageKey).toMatch(/^[0-9a-f]{2}\/[0-9a-f-]{36}$/); // 서버가 만든 키: 이름의 어떤 글자도 들어 있지 않다
      expect(row.originalName).not.toMatch(/[/\\]/);
    }
    expect(await mine()).toBe(4); // 경로가 섞인 이름 네 건만 행이 있다
  } finally {
    await db.$disconnect();
  }

  // 파일 id 자리의 경로 조작: 읽기 경로는 어느 것도 파일을 주지 않는다(교사 경로 404, 학생 경로 403).
  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const studentPage = await guest.newPage();
    await studentPage.goto("/");
    expect((await loginStudent(studentPage, student.code)).status).toBe(200);
    for (const id of ["..%2f..%2f..%2fetc%2fpasswd", "%2e%2e%2f%2e%2e%2fpackage.json", "..%5c..%5cwindows%5cwin.ini", "ab%2f00000000-0000-4000-8000-000000000000"]) {
      const asStudent = await studentPage.request.get(`/api/courses/${course.id}/files/${id}`);
      expect(asStudent.status(), `학생 ${id}`).toBe(403);
      const asTeacher = await page.request.get(`/api/admin/files/${id}`);
      expect(asTeacher.status(), `교사 ${id}`).toBe(404);
      expect(errorCodeOf(await asStudent.json()), `학생 ${id}`).toBe("forbidden");
      expect(errorCodeOf(await asTeacher.json()), `교사 ${id}`).toBe("not_found");
      for (const response of [asStudent, asTeacher]) expect(await response.text()).not.toMatch(/root:|\[fonts\]|"name": "classroom"/);
    }
  } finally {
    await guest.close();
  }
});

// ---------------------------------------------------------------------------------------------
test("[2] 마크다운 sanitize: 스크립트·이벤트 속성·javascript:·data:·외부 그림·iframe은 학생 화면에서 실행도 요청도 되지 않고 CSP 위반도 없다. 렌더 비용 상한은 400이다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const evil = [
    "<script>window.__xss = 1</script>",
    '<img src=x onerror="window.__xss = 2">',
    "[클릭](javascript:window.__xss=3)",
    "![외부](https://evil.example/x.png)",
    "![스킴 없음](//evil.example/y.png)",
    "![데이터](data:image/png;base64,iVBORw0KGgo=)",
    '<iframe src="https://evil.example/frame"></iframe>',
    '<a href="javascript:window.__xss=4" onclick="window.__xss=5">원시 링크</a>',
    "정상 **굵게** 글씨",
  ].join("\n\n");
  const { materialId } = await seedPdfMaterial(page, course.id, "악성 본문 시험", true, evil);

  // 렌더 비용 상한: 인용 중첩 40단계는 저장 자체가 400(markdown_too_deep)이다
  const tooDeep = await teacherApi(page).send("POST", `/api/admin/courses/${course.id}/materials`, { category: "document", title: "깊은 중첩", bodyMd: `${">".repeat(40)} x`, pinned: false, published: false });
  expect(tooDeep.status()).toBe(400);
  expect(((await tooDeep.json()) as { error: { code: string } }).error.code).toBe("markdown_too_deep");

  const guest = await newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo));
  try {
    const studentPage = await guest.newPage();
    const external: string[] = [];
    await studentPage.route((url) => !["localhost", "127.0.0.1"].includes(url.hostname), (route) => {
      external.push(route.request().url());
      return route.abort();
    });
    const settled = await watchViolations(studentPage);
    await studentPage.goto("/login");
    await studentPage.getByLabel("개별 코드").fill(student.code);
    await studentPage.waitForURL(`**/courses/${course.id}`);
    await hydrated(studentPage);
    await studentPage.waitForLoadState("networkidle");
    await studentPage.goto(`/courses/${course.id}/materials/${materialId}`);
    const body = studentPage.getByTestId("material-body");
    await expect(body.locator("strong")).toHaveText("굵게");
    await hydrated(studentPage);

    expect(await studentPage.evaluate(() => (window as unknown as { __xss?: number }).__xss), "스크립트가 실행되지 않았다").toBeUndefined();
    expect(await body.locator("script, img, iframe, object, embed, [onerror], [onclick]").count(), "본문에는 실행·로드 요소가 없다").toBe(0);
    const hrefs = await body.locator("a").evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));
    expect(hrefs.filter((href) => /^\s*(javascript|data):/i.test(href))).toEqual([]);
    await expect(body).toContainText("window.__xss = 1"); // 원시 HTML은 지워지지 않고 글자로 보인다(이스케이프)
    expect(external, "외부 호스트로 나간 요청").toEqual([]);
    expect(await settled(), "securitypolicyviolation").toEqual([]);
  } finally {
    await guest.close();
  }
});

// ---------------------------------------------------------------------------------------------
test("[2] 교사 간 자료·문항: 교사 B는 교사 A의 자료·소단원·문항·파일을 읽고 내 강좌로 복사할 수 있지만 수정·삭제는 모두 403이고 원본은 그대로다", async ({ page }) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const courseA = await createCourseFor(teacherA.id, yearId, { classNo: 2 });
  const courseB = await createCourseFor(teacherB.id, yearId, { classNo: 3 });
  const unit = await createUnitFor(courseA.id);
  const db = createTestDb();
  let problemId: string;
  try {
    problemId = (await db.problem.create({ data: { unitId: unit.id, difficulty: "low", sort: 1, bodyMd: "원본 문항 $x^2$", answerMd: "정답", published: true } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacherA);
  const material = await seedPdfMaterial(page, courseA.id, "교사 A의 자료", false); // 미공개여도 라이브러리에서 읽힌다
  await page.context().clearCookies();
  await loginAsTeacher(page, teacherB);
  const api = teacherApi(page);
  const course = `/api/admin/courses/${courseA.id}`;

  // 읽기: 라이브러리 상세, 파일(미공개 자료의 파일도), 문항 그림 경로가 아닌 소단원 상세
  expect((await page.request.get(`/api/admin/library/materials/${material.materialId}`)).status()).toBe(200);
  expect((await page.request.get(`/api/admin/library/units/${unit.id}`)).status()).toBe(200);
  const read = await page.request.get(`/api/admin/files/${material.fileId}`);
  expect(read.status()).toBe(200);
  expect(read.headers()["content-type"]).toBe("application/pdf");

  // 수정·삭제·첨부 변경: 원본의 강좌 경로로는 모두 403
  const attempts: { name: string; method: "POST" | "PATCH" | "DELETE"; path: string; data?: unknown }[] = [
    { name: "자료 수정", method: "PATCH", path: `${course}/materials/${material.materialId}`, data: { title: "침입" } },
    { name: "자료 삭제", method: "DELETE", path: `${course}/materials/${material.materialId}` },
    { name: "첨부 삭제", method: "DELETE", path: `${course}/materials/${material.materialId}/files/${material.fileId}` },
    { name: "소단원 수정", method: "PATCH", path: `${course}/units/${unit.id}`, data: { title: "침입" } },
    { name: "소단원 삭제", method: "DELETE", path: `${course}/units/${unit.id}` },
    { name: "문항 수정", method: "PATCH", path: `${course}/units/${unit.id}/problems/${problemId}`, data: { bodyMd: "침입" } },
    { name: "문항 삭제", method: "DELETE", path: `${course}/units/${unit.id}/problems/${problemId}` },
  ];
  for (const attempt of attempts) {
    const res = await api.send(attempt.method, attempt.path, attempt.data);
    expect(res.status(), attempt.name).toBe(403);
  }
  // 복사: 내 강좌로는 된다(사본은 내 것이다)
  expect((await api.send("POST", `/api/admin/courses/${courseB.id}/library-copy`, { kind: "material", id: material.materialId })).status()).toBe(201);
  expect((await api.send("POST", `/api/admin/courses/${courseB.id}/library-copy`, { kind: "unit", id: unit.id })).status()).toBe(201);
  // 내 강좌가 아닌 곳으로의 복사는 403
  expect((await api.send("POST", `${course}/library-copy`, { kind: "material", id: material.materialId })).status()).toBe(403);

  const check = createTestDb();
  try {
    expect(await check.material.findUniqueOrThrow({ where: { id: material.materialId } })).toMatchObject({ title: "교사 A의 자료", courseId: courseA.id });
    expect(await check.materialFile.count({ where: { materialId: material.materialId } })).toBe(1);
    expect(await check.unit.findUniqueOrThrow({ where: { id: unit.id } })).toMatchObject({ title: unit.title });
    expect(await check.problem.findUniqueOrThrow({ where: { id: problemId } })).toMatchObject({ bodyMd: "원본 문항 $x^2$" });
    expect(await check.material.count({ where: { courseId: courseA.id } })).toBe(1); // A의 강좌에는 아무것도 늘지 않았다
    expect(await check.material.count({ where: { courseId: courseB.id, copiedFromId: material.materialId } })).toBe(1);
  } finally {
    await check.$disconnect();
  }
});

// ---------------------------------------------------------------------------------------------
test("[2] 학생 간 403(열람 기록): 기록은 세션의 학생 것으로만 남고, 본문의 학생 id·다른 강좌 학생·교사의 요청은 기록을 만들지 못한다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [one, two] = await addStudentsTo(course.id, [1, 2]);
  const outsider = await createStudent();
  const unit = await createUnitFor(course.id);
  const db = createTestDb();
  let problemId: string, oneId: string, twoId: string;
  try {
    problemId = (await db.problem.create({ data: { unitId: unit.id, difficulty: "low", sort: 1, bodyMd: "문항", answerMd: "정답", published: true } })).id;
    oneId = (await db.student.findFirstOrThrow({ where: { courseId: course.id, number: one.number } })).id;
    twoId = (await db.student.findFirstOrThrow({ where: { courseId: course.id, number: two.number } })).id;
  } finally {
    await db.$disconnect();
  }
  const view = `/api/courses/${course.id}/problems/${problemId}/view`;
  const rows = async () => {
    const check = createTestDb();
    try {
      return await check.problemView.findMany({ where: { problemId } });
    } finally {
      await check.$disconnect();
    }
  };

  const [contextOne, contextOut] = await Promise.all([1, 2].map((slot) => newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo, slot))));
  try {
    const [pageOne, pageOut] = await Promise.all([contextOne, contextOut].map((context) => context.newPage()));
    await Promise.all([pageOne.goto("/"), pageOut.goto("/")]);
    expect((await loginStudent(pageOne, one.code)).status).toBe(200);
    expect((await loginStudent(pageOut, outsider.code)).status).toBe(200);

    // 다른 강좌 학생과 교사는 기록을 만들지 못한다
    expect((await pageFetch(pageOut, view, { method: "POST", body: { dwellMs: 1000 } })).status).toBe(403);
    await loginAsTeacher(page, teacher);
    expect((await pageFetch(page, view, { method: "POST", body: { dwellMs: 1000 } })).status).toBe(403);
    expect(await rows()).toEqual([]);

    // 본문에 다른 학생의 id를 실어도 400이고, 정상 요청은 세션의 학생 한 명의 행만 만든다
    expect((await pageFetch(pageOne, view, { method: "POST", body: { dwellMs: 1000, studentId: twoId } })).status).toBe(400);
    expect(await rows()).toEqual([]);
    expect((await pageFetch(pageOne, view, { method: "POST", body: { dwellMs: 1000 } })).status).toBe(200);
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0].studentId).toBe(oneId);
    expect(after.some((row) => row.studentId === twoId)).toBe(false);
    // 열람 기록을 읽는 학생 API는 없다(view 라우트는 POST만): 같은 주소의 GET은 405
    expect((await pageOne.request.get(view)).status()).toBe(405);
  } finally {
    await Promise.all([contextOne.close(), contextOut.close()]);
  }
});

// =============================================================================================
// 3단계 관문(이슈 #115): ARCHITECTURE.md 7절 [3] 항목 중 브라우저로 확인할 것. 라우트 핸들러 수준의 세부(db 시험)는 docs/security-checklist.md가 가리키고 여기서 되풀이하지 않는다.
// 여기에 더한 것: 교사 간 엔트리·첨부·메모·내보내기·템플릿 라우트 전체의 403(주소를 파일에서 모으므로 api/admin/courses/[courseId]/templates·entries 아래에 생기는 새 라우트는 자동으로 걸린다. 그 밖의 경로는 각 db 시험이 맡는다), 템플릿 읽기·복사 허용과 수정·삭제 403, 학생 간 403(엔트리·첨부).
// 자동 제출 없음은 db 시험(tests/db/no-auto-submit.test.ts)과 정적 시험(tests/unit/sheets-no-auto-submit-static.test.ts), 시나리오 spec(gate-3-scenarios.spec.ts)이 맡는다.

const SHEET_SCHEMA = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "memo", label: "소감", type: "long_text" },
    { key: "photo", label: "사진", type: "image" },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
  ],
};
const SECRET = "학생의 비공개 소감";

type SheetFixture = { templateId: string; entryId: string; attachmentId: string; noteId: string };

/** 템플릿 하나(게시)·그 학생의 제출한 엔트리·셀에 붙은 사진 한 장·교사 셀 메모 하나를 DB에 넣는다. 사진 파일 자체는 없어도 소유권 검사(403)는 그 앞에서 일어난다. */
async function seedSheetFixture(courseId: string, teacherId: string, studentNumber: number, status: "submitted" | "draft" = "submitted"): Promise<SheetFixture> {
  const db = createTestDb();
  try {
    const student = await db.student.findFirstOrThrow({ where: { courseId, number: studentNumber } });
    const template = await db.sheetTemplate.create({ data: { courseId, title: "격리 시험 표", mode: "assessment", schemaJson: SHEET_SCHEMA, published: true } });
    const entry = await db.sheetEntry.create({ data: { templateId: template.id, studentId: student.id, status, dataJson: { rows: [{ id: "r1", cells: { memo: SECRET } }] }, lastSavedAt: new Date(), submittedAt: status === "submitted" ? new Date() : null } });
    const attachmentId = crypto.randomUUID();
    await db.entryAttachment.create({
      data: { id: attachmentId, entryId: entry.id, studentId: student.id, columnKey: "photo", rowId: "r1", storageKey: `entry/${attachmentId.slice(0, 2)}/${attachmentId}`, originalName: "a.png", mime: "image/png", size: 4, sha256: "b".repeat(64) },
    });
    const note = await db.cellNote.create({ data: { entryId: entry.id, studentId: student.id, teacherId, rowId: "r1", columnKey: "memo", body: "교사 메모" } });
    return { templateId: template.id, entryId: entry.id, attachmentId, noteId: note.id };
  } finally {
    await db.$disconnect();
  }
}

/** 한 강좌의 시트 데이터 전체(템플릿·엔트리·첨부·메모·스냅숏). 요청이 아무것도 바꾸지 않았음을 본다. */
async function sheetSnapshot(courseId: string): Promise<string> {
  const db = createTestDb();
  try {
    const students = { student: { courseId } };
    return JSON.stringify({
      templates: await db.sheetTemplate.findMany({ where: { courseId }, orderBy: { id: "asc" } }),
      entries: await db.sheetEntry.findMany({ where: { template: { courseId } }, orderBy: { id: "asc" } }),
      attachments: await db.entryAttachment.findMany({ where: students, orderBy: { id: "asc" } }),
      notes: await db.cellNote.findMany({ where: students, orderBy: { id: "asc" } }),
      versions: await db.sheetEntryVersion.findMany({ where: students, orderBy: { id: "asc" } }),
    });
  } finally {
    await db.$disconnect();
  }
}

test("[3] 교사 간 엔트리: 교사 B는 교사 A의 엔트리·첨부·메모·내보내기·템플릿 라우트 전체에서 403이고 A의 시트 데이터는 그대로다 (소유 교사는 열린다)", async ({ page }) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const courseA = await createCourseFor(teacherA.id, yearId, { classNo: 2 });
  const courseB = await createCourseFor(teacherB.id, yearId, { classNo: 3 });
  await addStudentsTo(courseA.id, [41]);
  const sheet = await seedSheetFixture(courseA.id, teacherA.id, 41);
  const values: Record<string, string> = { courseId: courseA.id, templateId: sheet.templateId, entryId: sheet.entryId, attachmentId: sheet.attachmentId, noteId: sheet.noteId };
  const routes = routesUnder(["api/admin"], (param) => values[param] ?? crypto.randomUUID()).filter((route) => new RegExp(`^/api/admin/courses/${courseA.id}/(templates|entries)(/|$)`).test(route.path));
  for (const required of [/\/entries\/[^/]+$/, /\/entries\/[^/]+\/grade$/, /\/entries\/[^/]+\/reopen$/, /\/notes$/, /\/notes\/[^/]+$/, /\/attachments\/[^/]+$/, /\/export\.xlsx$/, /\/export-images\.zip$/, /\/templates\/[^/]+$/]) {
    expect(routes.some((route) => required.test(route.path)), `${required} 라우트가 목록에 있어야 한다`).toBe(true);
  }
  expect(routes.length).toBeGreaterThanOrEqual(16);

  // 양성 대조: 소유 교사는 같은 엔트리와 내보내기를 읽는다(403이 주소를 잘못 만들어서가 아님을 보인다)
  await loginAsTeacher(page, teacherA);
  expect((await pageFetch(page, `/api/admin/courses/${courseA.id}/entries/${sheet.entryId}`)).status).toBe(200);
  expect((await page.request.get(`/api/admin/courses/${courseA.id}/templates/${sheet.templateId}/export.xlsx`)).status()).toBe(200);
  await page.context().clearCookies();

  const before = await sheetSnapshot(courseA.id);
  await loginAsTeacher(page, teacherB);
  for (const route of routes) {
    const res = await pageFetch(page, route.path, { method: route.method, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} });
    expect(res.status, `${route.method} ${route.path}`).toBe(403);
    expect(errorCodeOf(res.body), `${route.method} ${route.path}`).toBe("forbidden");
    expect(JSON.stringify(res.body), `${route.method} ${route.path}`).not.toContain(SECRET);
  }
  // B 자신의 강좌 경로에 A의 엔트리 id를 넣어도 403이고, A의 템플릿 id는 B의 강좌에 없는 템플릿이라 404다(내용은 어느 쪽도 없다)
  for (const path of [`/api/admin/courses/${courseB.id}/entries/${sheet.entryId}`, `/api/admin/courses/${courseB.id}/entries/${sheet.entryId}/attachments/${sheet.attachmentId}`]) {
    expect((await pageFetch(page, path)).status, path).toBe(403);
  }
  expect((await pageFetch(page, `/api/admin/courses/${courseB.id}/templates/${sheet.templateId}/export.xlsx`)).status).toBe(404);
  // 화면: 학생 기록 목록과 기록 화면은 403 화면이다
  const screen = await page.goto(`/admin/courses/${courseA.id}/templates/${sheet.templateId}/entries`);
  expect(screen!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  expect(await page.locator("body").innerText()).not.toContain(SECRET);
  expect(await sheetSnapshot(courseA.id)).toBe(before);
});

test("[3] 교사 간 템플릿: 교사 B는 교사 A의 템플릿을 라이브러리에서 읽고 내 강좌로 복사할 수 있지만 수정·삭제·복제는 403이고 원본은 그대로다", async ({ page }) => {
  const [teacherA, teacherB] = [await createTeacherAccount("active"), await createTeacherAccount("active")];
  const yearId = await ensureSchoolYear(YEAR);
  const courseA = await createCourseFor(teacherA.id, yearId, { classNo: 2 });
  const courseB = await createCourseFor(teacherB.id, yearId, { classNo: 3 });
  await addStudentsTo(courseA.id, [41]);
  const sheet = await seedSheetFixture(courseA.id, teacherA.id, 41);
  const before = await sheetSnapshot(courseA.id);
  await loginAsTeacher(page, teacherB);
  const api = teacherApi(page);

  // 읽기: 라이브러리 목록과 미리보기. 학생 기록·학생 이름은 어디에도 없다
  const list = await pageFetch(page, "/api/admin/library?kind=templates");
  expect(list.status).toBe(200);
  expect((list.body as { items: { id: string }[] }).items.map((item) => item.id)).toContain(sheet.templateId);
  const detail = await pageFetch(page, `/api/admin/library/templates/${sheet.templateId}`);
  expect(detail.status).toBe(200);
  expect(JSON.stringify([list.body, detail.body])).not.toContain(SECRET);
  expect(JSON.stringify([list.body, detail.body])).not.toContain(sheet.entryId);

  // 수정·삭제·복제: 원본의 강좌 경로로는 403
  const own = `/api/admin/courses/${courseA.id}/templates/${sheet.templateId}`;
  for (const attempt of [
    { name: "템플릿 수정", method: "PATCH" as const, path: own, data: { title: "침입" } },
    { name: "템플릿 게시 취소", method: "PATCH" as const, path: own, data: { published: false } },
    { name: "템플릿 삭제", method: "DELETE" as const, path: own },
    { name: "템플릿 복제", method: "POST" as const, path: `${own}/duplicate` },
  ]) {
    expect((await api.send(attempt.method, attempt.path, attempt.data)).status(), attempt.name).toBe(403);
  }
  // 복사: 내 강좌로는 되고(사본은 내 비공개 템플릿), A의 강좌로는 403
  expect((await api.send("POST", `/api/admin/courses/${courseB.id}/library-copy`, { kind: "template", id: sheet.templateId })).status()).toBe(201);
  expect((await api.send("POST", `/api/admin/courses/${courseA.id}/library-copy`, { kind: "template", id: sheet.templateId })).status()).toBe(403);

  expect(await sheetSnapshot(courseA.id)).toBe(before); // A 강좌에는 아무것도 늘거나 바뀌지 않았다
  const db = createTestDb();
  try {
    const copies = await db.sheetTemplate.findMany({ where: { courseId: courseB.id, copiedFromId: sheet.templateId } });
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ published: false, title: expect.stringContaining("격리 시험 표") });
    expect(await db.sheetEntry.count({ where: { templateId: copies[0].id } })).toBe(0); // 학생 기록은 복사되지 않는다
  } finally {
    await db.$disconnect();
  }
});

test("[3] 학생 간 403(엔트리·첨부): 같은 강좌의 다른 학생도 다른 강좌 학생도 남의 엔트리를 읽거나 쓰거나 제출하거나 사진을 보지 못하고, 내 엔트리 목록에는 내 것만 있다", async ({ browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [owner, peer] = await addStudentsTo(course.id, [1, 2]);
  const outsider = await createStudent();
  // 쓰기 시험은 제출한 엔트리(entry_locked 403으로 통과해 버린다)가 아니라 draft 엔트리로 한다. 소유 학생의 같은 요청이 200임을 마지막에 대조한다.
  const sheet = await seedSheetFixture(course.id, teacher.id, owner.number, "draft");
  const before = await sheetSnapshot(course.id);
  const base = `/api/courses/${course.id}/entries/${sheet.entryId}`;

  const contexts = await Promise.all([1, 2, 3].map((slot) => newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo, slot))));
  try {
    const [peerPage, outPage, ownerPage] = await Promise.all(contexts.map((context) => context.newPage()));
    await Promise.all([peerPage.goto("/"), outPage.goto("/"), ownerPage.goto("/")]);
    expect((await loginStudent(ownerPage, owner.code)).status).toBe(200);
    expect((await loginStudent(peerPage, peer.code)).status).toBe(200);
    expect((await loginStudent(outPage, outsider.code)).status).toBe(200);
    const peerId = await studentIdOf(course.id, peer.number);

    const attempts = [
      { name: "엔트리 쓰기", method: "PATCH", path: base, body: JSON.stringify({ cells: [{ rowId: "r1", key: "memo", value: "침입" }] }) },
      { name: "제출", method: "POST", path: `${base}/submit` },
      { name: "첨부 읽기", method: "GET", path: `${base}/attachments/${sheet.attachmentId}` },
      { name: "첨부 삭제", method: "DELETE", path: `${base}/attachments/${sheet.attachmentId}` },
      { name: "첨부 올리기", method: "POST", path: `${base}/attachments?columnKey=photo&rowId=r1&name=a.png`, body: "x" },
    ];
    for (const [who, target, studentId] of [["같은 강좌 다른 학생", peerPage, peerId], ["다른 강좌 학생", outPage, outsider.id]] as const) {
      // 화면 클라이언트처럼 기대 학생 헤더(X-Student-Id)와 If-Match를 실어도 남의 엔트리는 403이다
      for (const attempt of attempts) {
        const res = await target.evaluate(
          async ({ attempt, studentId }) => {
            const response = await fetch(attempt.path, { method: attempt.method, headers: { "x-student-id": studentId, "if-match": '"1"' }, body: attempt.body });
            return { status: response.status, text: await response.text() };
          },
          { attempt, studentId },
        );
        expect(res.status, `${who}: ${attempt.name}`).toBe(403);
        expect(errorCodeOf(JSON.parse(res.text)), `${who}: ${attempt.name}`).toBe("forbidden"); // 제출 잠금(entry_locked)이 아니라 소유권 거부다
        expect(res.text, `${who}: ${attempt.name}`).not.toContain(SECRET);
      }
    }
    // 내 엔트리 목록에는 남의 엔트리·내용이 없다
    const mine = await peerPage.evaluate(
      async ({ path, studentId }) => {
        const response = await fetch(path, { headers: { "x-student-id": studentId } });
        return { status: response.status, text: await response.text() };
      },
      { path: `/api/courses/${course.id}/entries/mine`, studentId: peerId },
    );
    expect(mine.status).toBe(200);
    expect(mine.text).not.toContain(sheet.entryId);
    expect(mine.text).not.toContain(SECRET);
    // 남의 엔트리 화면 주소도 내용을 보이지 않는다(자기 템플릿 화면으로 돌아오거나 빈 기록)
    await peerPage.goto(`/courses/${course.id}/assessment/${sheet.templateId}`);
    await expect(peerPage.locator("body")).not.toContainText(SECRET);
    expect(await sheetSnapshot(course.id)).toBe(before);

    // 양성 대조: 소유 학생의 같은 쓰기는 200이다(위 403이 요청 모양 오류 때문이 아님을 보인다)
    const own = await ownerPage.evaluate(
      async ({ path, studentId }) => {
        const response = await fetch(path, { method: "PATCH", headers: { "x-student-id": studentId, "if-match": '"1"', "content-type": "application/json" }, body: JSON.stringify({ cells: [{ rowId: "r1", key: "memo", value: "내가 고침" }] }) });
        return response.status;
      },
      { path: base, studentId: await studentIdOf(course.id, owner.number) },
    );
    expect(own).toBe(200);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

// =============================================================================================
// 4단계 관문(이슈 #154): ARCHITECTURE.md 7절 [4] 항목을 브라우저로 확인한다. 판정 순서·경계 시각·범위의 세부는 db 시험이 맡고(docs/security-checklist.md),
// 종료 경고·종료 순간처럼 시각을 움직여야 하는 화면은 student-access.clock.spec·admin-access.clock.spec이 맡는다.
// 여기의 "시간 밖"은 날짜 예외(closed)로 만든다: 실행 시각과 상관없이 닫힌다(자정에 걸쳐도 닫혀 있게 오늘과 내일 둘 다).

const PORTFOLIO_PHOTO_SCHEMA = {
  version: 1,
  mode: "portfolio",
  layout: "rows",
  rowMode: "growable",
  columns: [
    { key: "memo", label: "활동", type: "long_text" },
    { key: "photo", label: "사진", type: "image" },
  ],
};
const CLOSED_MESSAGE_AI = "지금은 AI에게 질문할 수 있는 시간이 아닙니다.";

/** 화면 클라이언트처럼 기대 학생 헤더와 If-Match를 실어 페이지 안에서 fetch한다. */
async function studentSend(page: Page, studentId: string, method: string, path: string, body?: string) {
  const res = await page.evaluate(
    async ({ studentId, method, path, body }) => {
      const headers: Record<string, string> = { "x-student-id": studentId, "if-match": '"1"' };
      if (body?.startsWith("{")) headers["content-type"] = "application/json";
      const response = await fetch(path, { method, headers, body });
      return { status: response.status, text: await response.text() };
    },
    { studentId, method, path, body },
  );
  return { status: res.status, text: res.text, code: res.status >= 400 ? errorCodeOf(JSON.parse(res.text)) : null };
}

test.describe("[4] 시간 외 423", () => {
  exclusiveAiGlobal(test); // AI 질문 창은 학교 전체 스위치가 켜져 있어야 보인다. 다른 AI spec이 끄는 동안 돌지 않게 한다.

  test("닫힌 시간에는 수행평가 읽기·모든 쓰기·AI 질문이 423이고 DB가 그대로이며, 화면은 시간 외 안내를 보인다 (열면 같은 쓰기가 200)", async ({ page }) => {
    const teacher = await createTeacherAccount("active");
    const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
    const unit = await createUnitFor(course.id);
    const [student] = await addStudentsTo(course.id, [1]);
    const sheet = await seedSheetFixture(course.id, teacher.id, student.number, "draft");
    const studentId = await studentIdOf(course.id, student.number);
    const db = createTestDb();
    const closed = ["assessment", "portfolio", "ai"] as const;
    try {
      const portfolio = await db.sheetTemplate.create({ data: { courseId: course.id, title: "시간 외 일지", mode: "portfolio", schemaJson: PORTFOLIO_PHOTO_SCHEMA, published: true } });
      const problem = await db.problem.create({ data: { unitId: unit.id, difficulty: "low", bodyMd: "x + 1 = 3일 때 x를 구하시오.", published: true } });
      await db.aiSettings.create({ data: { courseId: course.id, enabled: true } });
      await db.accessOverride.createMany({
        data: closed.flatMap((tab) => [today(), addDays(today(), 1)].map((date) => ({ courseId: course.id, tab, onDate: toDateColumn(date), mode: "closed" as const }))),
      });
      const before = await sheetSnapshot(course.id);

      await page.goto("/");
      expect((await loginStudent(page, student.code)).status).toBe(200);
      const base = `/api/courses/${course.id}`;
      const entry = `${base}/entries/${sheet.entryId}`;
      const slot = "columnKey=photo&rowId=r1&name=a.png";
      const writes = [
        { method: "PATCH", path: entry, body: JSON.stringify({ cells: [{ rowId: "r1", key: "memo", value: "시간 밖" }] }) },
        { method: "POST", path: `${entry}/submit` },
        { method: "POST", path: `${entry}/attachments?${slot}`, body: "x" },
        { method: "DELETE", path: `${entry}/attachments/${sheet.attachmentId}` },
        { method: "POST", path: `${base}/templates/${portfolio.id}/entry`, body: JSON.stringify({ cells: [] }) },
        { method: "POST", path: `${base}/templates/${portfolio.id}/entry/attachments?${slot}`, body: "x" },
        { method: "POST", path: `${base}/ai/ask`, body: JSON.stringify({ message: "어디서 시작해요?", problemId: problem.id }) },
      ];
      // 새 학생 쓰기 라우트가 생기면 여기서 실패한다(막을지 정해 목록에 넣는다). 열람 기록만 시간 밖에도 받는다(ADR 0024 2절).
      const writeRoutes = routesUnder(["api/courses"], () => "ID").filter((route) => route.method !== "GET" && !/\/problems\/ID\/view$/.test(route.path));
      const keys = (list: ApiRoute[]) => list.map((r) => `${r.method} ${r.path.split("?")[0].replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "ID")}`).sort();
      expect(keys(writes)).toEqual(keys(writeRoutes));
      for (const write of writes) {
        const res = await studentSend(page, studentId, write.method, write.path, write.body);
        expect([res.status, res.code], `${write.method} ${write.path}`).toEqual([423, "closed"]);
      }
      // 수행평가 읽기: 첨부는 423, 목록에서는 빠진다(포트폴리오와 AI 기록 읽기는 시간과 무관하다)
      const read = await studentSend(page, studentId, "GET", `${entry}/attachments/${sheet.attachmentId}`);
      expect([read.status, read.code]).toEqual([423, "closed"]);
      for (const path of [`${base}/templates`, `${base}/entries/mine`]) {
        const res = await studentSend(page, studentId, "GET", path);
        expect(res.status, path).toBe(200);
        expect(JSON.parse(res.text).closedTabs, path).toContain("assessment");
        expect(res.text, path).not.toContain(SECRET);
        expect(res.text, path).not.toContain(sheet.templateId);
      }
      expect((await studentSend(page, studentId, "GET", `${base}/ai/threads/mine`)).status).toBe(200);
      expect(await sheetSnapshot(course.id)).toBe(before);
      expect(await db.aiThread.count({ where: { courseId: course.id } })).toBe(0);

      // 화면: 수행평가는 안내만, 포트폴리오는 읽고 입력만 닫힘, AI는 보낸 질문에 시간 외 안내
      for (const path of [`/courses/${course.id}/assessment`, `/courses/${course.id}/assessment/${sheet.templateId}`]) {
        await page.goto(path);
        await expect(page.getByTestId("closed-tab-notice")).toContainText("수행평가");
        await expect(page.locator("body")).not.toContainText(SECRET);
      }
      await page.goto(`/courses/${course.id}/portfolio/${portfolio.id}`);
      await expect(page.getByTestId("closed-banner")).toBeVisible();
      await expect(page.getByRole("button", { name: "행 추가" })).toBeDisabled();
      await page.goto(`/courses/${course.id}/problems`);
      await hydrated(page);
      const panel = page.getByTestId("ai-panel");
      await panel.getByLabel("질문", { exact: true }).fill("어디서 시작해요?");
      await panel.getByRole("button", { name: "질문하기" }).click();
      await expect(panel.getByRole("alert")).toContainText(CLOSED_MESSAGE_AI);

      // 양성 대조: 예외를 지우면 같은 엔트리 쓰기가 200이다(423이 요청 모양 때문이 아님을 보인다)
      await db.accessOverride.deleteMany({ where: { courseId: course.id } });
      expect((await studentSend(page, studentId, writes[0].method, writes[0].path, writes[0].body)).status).toBe(200);
    } finally {
      await db.$disconnect();
    }
  });
});

/** 교사 한 명의 4단계 데이터: 시간표·AI 설정·질답, 감사 기록(강좌·계정·강좌 없음), 알림(강좌·개인). 감사 action은 marker로 시작해 다른 시험의 기록과 섞이지 않는다. */
async function seedStage4Fixture(role: "owner" | "teacher", marker: string) {
  const teacher = await createTeacherAccount("active", role);
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  const studentId = await studentIdOf(course.id, student.number);
  const db = createTestDb();
  try {
    await db.accessWindow.create({ data: { courseId: course.id, tab: "assessment", weekday: 1, startTime: toTimeColumn(9 * 3600), endTime: toTimeColumn(10 * 3600) } });
    await db.aiSettings.create({ data: { courseId: course.id, enabled: true, extraPrompt: `지침 ${marker}` } });
    const thread = await db.aiThread.create({ data: { courseId: course.id, studentId } });
    await db.aiMessage.create({ data: { threadId: thread.id, courseId: course.id, studentId, role: "user", content: `질문 ${marker}` } });
    const log = (action: string, courseId: string | null, actorType: "teacher" | "system") =>
      db.auditLog.create({ data: { action: `${marker}.${action}`, courseId, actorType, actorId: actorType === "teacher" ? teacher.id : null } });
    await log("course", course.id, "teacher");
    await log("account", null, "teacher");
    await log("system", null, "system");
    const notice = await db.notification.create({ data: { teacherId: teacher.id, courseId: course.id, studentId, kind: "duplicate_session", body: `알림 ${marker}` } });
    const personal = await db.notification.create({ data: { teacherId: teacher.id, kind: "ai_budget", body: `개인 알림 ${marker}` } });
    return { teacher, courseId: course.id, threadId: thread.id, noticeIds: [notice.id, personal.id], marker };
  } finally {
    await db.$disconnect();
  }
}

async function stage4Snapshot(courseId: string, teacherId: string): Promise<string> {
  const db = createTestDb();
  try {
    return JSON.stringify({
      windows: await db.accessWindow.findMany({ where: { courseId } }),
      overrides: await db.accessOverride.findMany({ where: { courseId } }),
      manual: await db.manualOpen.findMany({ where: { courseId } }),
      settings: await db.aiSettings.findMany({ where: { courseId } }),
      threads: await db.aiThread.findMany({ where: { courseId } }),
      notifications: await db.notification.findMany({ where: { teacherId }, orderBy: { id: "asc" } }),
    });
  } finally {
    await db.$disconnect();
  }
}

test("[4] 교사 간 시간표·AI·감사·알림: 서로의 강좌 라우트와 화면은 403이고 목록이 섞이지 않는다 (owner도 같고, 강좌 없는 기록은 owner만)", async ({ page }) => {
  const id = suffix();
  const a = await seedStage4Fixture("owner", `gatea${id}`);
  const b = await seedStage4Fixture("teacher", `gateb${id}`);
  const items = async (path: string) => {
    const res = await pageFetch(page, path);
    expect(res.status, path).toBe(200);
    return JSON.stringify((res.body as { items: unknown[] }).items);
  };

  for (const [me, other] of [[b, a], [a, b]] as const) {
    const who = me === a ? "owner → 교사" : "교사 → owner";
    await page.context().clearCookies();
    await loginAsTeacher(page, me.teacher);
    const before = await stage4Snapshot(other.courseId, other.teacher.id);

    const values: Record<string, string> = { courseId: other.courseId, threadId: other.threadId, tab: "assessment" };
    const routes = routesUnder(["api/admin"], (param) => values[param] ?? crypto.randomUUID()).filter((route) => new RegExp(`^/api/admin/courses/${other.courseId}/(access|ai)(/|$)`).test(route.path));
    for (const required of [/\/access$/, /\/access\/windows\/assessment$/, /\/access\/overrides$/, /\/access\/manual-open$/, /\/ai\/settings$/, /\/ai\/threads$/, /\/ai\/threads\/[^/]+$/]) {
      expect(routes.some((route) => required.test(route.path)), `${required} 라우트가 목록에 있어야 한다`).toBe(true);
    }
    for (const route of routes) {
      const res = await pageFetch(page, route.path, { method: route.method, body: route.method === "GET" || route.method === "DELETE" ? undefined : {} });
      expect([res.status, errorCodeOf(res.body)], `${who} ${route.method} ${route.path}`).toEqual([403, "forbidden"]);
      expect(JSON.stringify(res.body)).not.toContain(other.marker);
    }
    // 양성 대조: 내 강좌의 같은 주소는 열린다
    expect((await pageFetch(page, `/api/admin/courses/${me.courseId}/access`)).status).toBe(200);
    expect((await pageFetch(page, `/api/admin/courses/${me.courseId}/ai/threads/${me.threadId}`)).status).toBe(200);
    for (const path of ["access", "ai/settings", "ai/threads"]) {
      const screen = await page.goto(`/admin/courses/${other.courseId}/${path}`);
      expect(screen!.status(), `${who} 화면 ${path}`).toBe(403);
      await expect(page.locator("body")).not.toContainText(other.marker);
    }

    // 감사 기록: 상대 강좌 지정은 403, 어느 scope에도 상대 강좌 기록이 없다
    expect((await pageFetch(page, `/api/admin/audit?courseId=${other.courseId}`)).status).toBe(403);
    const mine = await items(`/api/admin/audit?action=${me.marker}.`);
    expect(mine).toContain(`${me.marker}.course`);
    expect(await items(`/api/admin/audit?action=${other.marker}.`)).toBe("[]");
    const account = await items(`/api/admin/audit?scope=account&action=${me.marker}.`);
    expect(account).toContain(`${me.marker}.account`);
    expect(await items(`/api/admin/audit?scope=account&action=${other.marker}.`)).toBe("[]");

    // 알림: 목록에 섞이지 않고, 상대 알림의 읽음 처리는 403, 모두 읽음은 내 것만
    const list = await items("/api/admin/notifications");
    expect(list).toContain(`알림 ${me.marker}`);
    expect(list).not.toContain(other.marker);
    for (const noticeId of other.noticeIds) {
      expect((await pageFetch(page, `/api/admin/notifications/${noticeId}/read`, { method: "POST" })).status, `${who} 알림 읽음`).toBe(403);
    }
    expect((await pageFetch(page, "/api/admin/notifications/read-all", { method: "POST" })).status).toBe(200);
    expect(await stage4Snapshot(other.courseId, other.teacher.id), who).toBe(before);
  }

  // 강좌 없는 기록(scope=system): 마지막으로 로그인한 owner는 강좌 없는 기록 전부를 보고(강좌 기록은 없다), 일반 교사는 403이다
  const system = await items(`/api/admin/audit?scope=system&action=${b.marker}.`);
  expect(system).toContain(`${b.marker}.system`);
  expect(system).toContain(`${b.marker}.account`);
  expect(system).not.toContain(`${b.marker}.course`);
  await page.context().clearCookies();
  await loginAsTeacher(page, b.teacher);
  expect((await pageFetch(page, "/api/admin/audit?scope=system")).status).toBe(403);
});

test("[4] 학생 간 403(AI 질답): 내 질답 목록에는 내 것만 있고, 같은 강좌의 다른 학생도 다른 강좌 학생도 남의 스레드를 이어 물을 수 없다", async ({ browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [owner, peer] = await addStudentsTo(course.id, [1, 2]);
  const outsider = await createStudent();
  const ownerId = await studentIdOf(course.id, owner.number);
  const db = createTestDb();
  const contexts = await Promise.all([1, 2, 3].map((slot) => newGuestContext(browser, baseURL!, testInfo, workerClientIp(testInfo, slot))));
  try {
    const thread = await db.aiThread.create({ data: { courseId: course.id, studentId: ownerId } });
    await db.aiMessage.create({ data: { threadId: thread.id, courseId: course.id, studentId: ownerId, role: "user", content: SECRET } });
    const [ownerPage, peerPage, outPage] = await Promise.all(contexts.map((context) => context.newPage()));
    await Promise.all([ownerPage.goto("/"), peerPage.goto("/"), outPage.goto("/")]);
    expect((await loginStudent(ownerPage, owner.code)).status).toBe(200);
    expect((await loginStudent(peerPage, peer.code)).status).toBe(200);
    expect((await loginStudent(outPage, outsider.code)).status).toBe(200);

    const mineOf = (page: Page, courseId: string) => pageFetch(page, `/api/courses/${courseId}/ai/threads/mine`);
    expect(JSON.stringify((await mineOf(ownerPage, course.id)).body)).toContain(thread.id); // 양성 대조
    const peerMine = await mineOf(peerPage, course.id);
    expect(peerMine.status).toBe(200);
    expect((peerMine.body as { threads: unknown[] }).threads).toEqual([]);
    expect((await mineOf(outPage, course.id)).status).toBe(403);
    expect(JSON.stringify((await mineOf(outPage, outsider.courseId)).body)).not.toContain(thread.id);

    // 남의 스레드 id로 이어 묻기: 같은 강좌 학생(자기 강좌 주소), 다른 강좌 학생(자기 주소와 남의 주소) 모두 403 forbidden이고 메시지는 늘지 않는다
    for (const [who, page, courseId] of [["같은 강좌", peerPage, course.id], ["다른 강좌·자기 주소", outPage, outsider.courseId], ["다른 강좌·남의 주소", outPage, course.id]] as const) {
      const res = await pageFetch(page, `/api/courses/${courseId}/ai/ask`, { method: "POST", body: { threadId: thread.id, message: "이어서" } });
      expect([res.status, errorCodeOf(res.body)], who).toEqual([403, "forbidden"]);
      expect(JSON.stringify(res.body), who).not.toContain(SECRET);
    }
    expect(await db.aiMessage.count({ where: { threadId: thread.id } })).toBe(1);
  } finally {
    await db.$disconnect();
    await Promise.all(contexts.map((context) => context.close()));
  }
});
