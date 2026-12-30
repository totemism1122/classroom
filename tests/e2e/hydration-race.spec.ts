import { expect, test, type Page } from "@playwright/test";
import { courseLabel } from "@/lib/format";
import { loginAsTeacher } from "./support/admin";
import { createTestDb } from "../db/helpers";
import { addStudentsTo, createCourseFor, createStudent, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 이슈 #24 회귀 시험: hydration(React가 서버 렌더 DOM에 이벤트 처리를 붙이는 일)이 끝나기 전의 상호작용이 입력 유실로 이어지지 않는다.
// 자연 발생을 기다리지 않고 JS 청크 응답을 붙잡거나(게이트) 렌더 직후 이벤트를 보내 그 순간을 결정적으로 만든다.
//
// 막으려는 실패 세 가지 (모두 같은 원인: hydration 전·effect 등록 전 상호작용이 React에 닿지 않는다)
//  1) 셸의 [ 키: 사이드바가 화면에 붙은 뒤 useEffect로 리스너가 달리기까지 25~130ms 동안 키가 사라진다.
//  2) 관리 폼의 제어 입력: hydration 전에 채운 값은 React state에 반영되지 않는다(기본값으로 제출되거나 필수 검증에 걸린다).
//  3) 관리 폼의 제출: hydration 전에 누르면 브라우저 기본 동작(GET 이동)이 되어 화면 상태가 초기화된다.
// 2)·3)은 hydration 전에 폼 입력·버튼을 잠가(useHydrated + fieldset disabled) 막는다.
//  4) 서버 렌더된 type="button" onClick 버튼(이슈 #42): hydration 전에 누르면 React 처리기가 없어 클릭이 조용히 사라진다.
//     fieldset 밖의 이런 버튼은 disabled={... || !hydrated}로 잠근다.

test.describe.configure({ timeout: 120_000 });

/** 문서(HTML) 요청 기록. 네이티브 폼 제출은 새 문서 요청이 된다. */
function watchDocuments(page: Page): string[] {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "document") requests.push(`${request.method()} ${request.url().replace(/^https:\/\/[^/]+/, "")}`);
  });
  return requests;
}

/** 자바스크립트 청크(.js) 응답을 release() 전까지 붙잡는다. 문서(HTML)는 그대로 와서 서버 렌더 화면은 보인다. */
async function holdScripts(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(
    (url) => url.pathname.startsWith("/_next/static/chunks/") && url.pathname.endsWith(".js"),
    async (route) => {
      await gate;
      try {
        await route.continue();
      } catch {
        // 붙잡은 사이 문서가 바뀌어 요청이 이미 취소됐다
      }
    },
  );
  return release;
}

type Mid = { caught: boolean; done: boolean; disabledThen: boolean | null };

/** 게이트를 풀기 전에 걸어 둔다. "React 컨테이너는 있는데 대상 버튼에는 props가 아직 없는" 첫 순간에 버튼이 잠겨 있었는지 기록한다. */
async function watchMidHydration(page: Page, buttonSelector: string) {
  await page.evaluate((selector) => {
    const probe: Mid = { caught: false, done: false, disabledThen: null };
    (window as unknown as { __mid: Mid }).__mid = probe;
    const hasProps = (n: Element) => Object.keys(n).some((k) => k.startsWith("__reactProps$"));
    const hasContainer = () => Object.keys(document).some((k) => k.startsWith("__reactContainer$"));
    const button = document.querySelector(selector) as HTMLButtonElement;
    const channel = new MessageChannel();
    const started = performance.now();
    channel.port1.onmessage = () => {
      if (hasProps(button) || performance.now() - started > 20_000) {
        probe.done = true; // 순간을 잡지 못하고 끝났다(이미 hydrate됐거나 시간 초과)
        return;
      }
      if (hasContainer()) {
        probe.caught = true;
        probe.done = true;
        probe.disabledThen = button.matches(":disabled");
        return;
      }
      channel.port2.postMessage(0);
    };
    channel.port2.postMessage(0);
  }, buttonSelector);
}

// 순간을 잡으면 그때 잠겨 있었는지 단언하고, 못 잡으면(빠른 기기에서는 정상) [note]만 남기고 통과한다.
// 회귀 판정은 "JS가 오기 전" 게이트 시험이 맡고, 이 시험은 그 사이 구간을 덧보는 보조다.
async function expectMidHydrationLocked(page: Page) {
  await page.waitForFunction(() => (window as unknown as { __mid: Mid }).__mid.done, undefined, { timeout: 30_000 });
  const mid = await page.evaluate(() => (window as unknown as { __mid: Mid }).__mid);
  if (!mid.caught) {
    console.log("[note] hydration 도중 순간을 잡지 못했다(게이트 해제 직후 이미 끝남)");
    test.info().annotations.push({ type: "note", description: "hydration 도중 순간을 잡지 못했다" });
  } else {
    expect(mid.disabledThen, "컨테이너는 있고 버튼은 아직 hydrate되지 않은 순간에도 잠겨 있어야 한다").toBe(true);
  }
}

// ───────── 셸 ─────────
test("사이드바가 DOM에 붙는 순간 보낸 [ 키가 사이드바를 접는다 (keydown 리스너는 커밋 단계에서 붙는다)", async ({ page }) => {
  // 로그인은 문서를 새로 읽는다(이슈 292·294). 셸이 화면 안 이동으로 붙는 순간을 보려고 API로 로그인한 뒤 Next의 router(window.next.router)로 옮긴다.
  const teacher = await createTeacherAccount("active");
  await page.addInitScript(() => {
    const w = window as unknown as { __kd: number };
    w.__kd = 0;
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (this === window && type === "keydown") w.__kd++;
      return add.call(this, type, listener, options);
    };
  });
  await page.goto("/admin/login");
  await expect(page.getByRole("button", { name: "로그인" })).toBeEnabled(); // hydration이 끝나 router가 있다
  const status = await page.evaluate(
    async (body) => (await fetch("/api/auth/teacher", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status,
    { email: teacher.email, password: teacher.password, trustDevice: false },
  );
  expect(status).toBe(200);
  await page.evaluate(() => {
    const w = window as unknown as { __kd: number; __probe: { fired: boolean; listenersAtFire: number } };
    const probe = { fired: false, listenersAtFire: -1 };
    w.__probe = probe;
    const observer = new MutationObserver(() => {
      if (probe.fired || !document.getElementById("app-sidebar")) return;
      probe.fired = true;
      probe.listenersAtFire = w.__kd;
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "[", bubbles: true }));
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.evaluate(() => (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push("/admin"));
  await page.waitForURL(/\/admin$/);
  await expect(page.locator("#app-sidebar")).toBeVisible();
  const probe = await page.evaluate(() => (window as unknown as { __probe: { fired: boolean; listenersAtFire: number } }).__probe);
  expect(probe.fired).toBe(true);
  expect(probe.listenersAtFire, "사이드바가 붙는 순간 keydown 리스너가 이미 있어야 한다").toBeGreaterThan(0);
  await expect(page.locator("#app-sidebar")).toHaveCSS("width", "64px");
});

// ───────── 학년도 만들기 (owner) ─────────
const NEW_YEAR_FORM = "section[aria-labelledby=new-year-heading] form";
// 연도 충돌 방지: 프로젝트별 대역(ipad 2000~2019, chromebook 2020~2039)을 variant별 10년 하위 대역으로 나누고, 그 안에서 DB에 아직 없는 연도를 무작위로 고른다.
// 재시도·--repeat-each로 같은 시험이 다시 돌아도 앞서 만든 연도를 건너뛴다. 다른 시험의 대역(admin-courses의 2040~2079)과도 겹치지 않는다.
async function freeYear(project: string, variant: number): Promise<number> {
  const low = (project === "ipad" ? 2000 : 2020) + variant * 10;
  const db = createTestDb();
  try {
    const taken = new Set((await db.schoolYear.findMany({ where: { year: { gte: low, lt: low + 10 } }, select: { year: true } })).map((y) => y.year));
    const free = Array.from({ length: 10 }, (_, i) => low + i).filter((y) => !taken.has(y));
    if (free.length === 0) throw new Error(`${low}~${low + 9}년이 모두 쓰였습니다. variant 대역을 넓히세요.`);
    return free[Math.floor(Math.random() * free.length)];
  } finally {
    await db.$disconnect();
  }
}

async function expectYearCreated(page: Page, year: number) {
  await expect(page.getByTestId("panel-message")).toHaveText("학년도를 만들었습니다.");
  await expect(page.getByRole("region", { name: `${year}학년도`, exact: true })).toBeVisible();
}

async function fillAndSubmitYear(page: Page, year: number) {
  const form = page.getByRole("region", { name: "학년도 만들기 (관리 교사)" });
  await form.getByLabel("학년도").fill(String(year));
  await form.getByLabel("시작일").fill(`${year}-03-02`);
  await form.getByLabel("종료일").fill(`${year + 1}-02-28`);
  await form.getByRole("button", { name: "학년도 만들기" }).click();
  await expectYearCreated(page, year);
}

// 막는 것: hydration 전에 폼을 채우고 눌러 네이티브 GET 제출(상태 초기화)이 일어나는 것.
test("학년도 만들기 폼은 JS가 오기 전에는 잠겨 있어 눌러도 문서 이동이 없고, JS가 오면 정상 동작한다", async ({ page }, testInfo) => {
  const year = await freeYear(testInfo.project.name, 0);
  await loginAsTeacher(page, await createTeacherAccount("active", "owner"));
  const release = await holdScripts(page);
  const documents = watchDocuments(page);
  try {
    await page.goto("/admin/courses", { waitUntil: "domcontentloaded" });
    const form = page.getByRole("region", { name: "학년도 만들기 (관리 교사)" });
    await expect(form.getByLabel("학년도")).toBeDisabled();
    await expect(form.getByLabel("시작일")).toBeDisabled();
    await expect(form.getByLabel("종료일")).toBeDisabled();
    await expect(form.getByRole("button", { name: "학년도 만들기" })).toBeDisabled();
    await form.getByRole("button", { name: "학년도 만들기" }).click({ force: true }); // 잠긴 버튼은 제출을 만들지 않는다
    await page.waitForTimeout(500);
    expect(documents, "클릭이 네이티브 폼 제출(문서 이동)을 만들면 안 된다").toEqual([expect.stringMatching(/^GET \/admin\/courses$/)]);
  } finally {
    release();
  }
  await expect(page.getByRole("region", { name: "학년도 만들기 (관리 교사)" }).getByLabel("학년도")).toBeEnabled();
  await fillAndSubmitYear(page, year);
});

// 막는 것: hydration이 막 시작된 순간(컨테이너는 있고 버튼은 아직 hydrate 전)에도 폼이 잠겨 있어야 한다. 입력 유실로 필수 검증에 걸리는 경로.
test("학년도 만들기 폼은 hydration 도중에도 잠겨 있고, 끝나면 정상 동작한다", async ({ page }, testInfo) => {
  const year = await freeYear(testInfo.project.name, 1);
  await loginAsTeacher(page, await createTeacherAccount("active", "owner"));
  const release = await holdScripts(page);
  try {
    await page.goto("/admin/courses", { waitUntil: "domcontentloaded" });
    await watchMidHydration(page, `${NEW_YEAR_FORM} button[type=submit]`);
  } finally {
    release();
  }
  await expectMidHydrationLocked(page);
  await expect(page.getByRole("region", { name: "학년도 만들기 (관리 교사)" }).getByLabel("학년도")).toBeEnabled();
  await fillAndSubmitYear(page, year);
});

// ───────── 인원 수로 번호 발급 ─────────
const SLOT_FORM = "section[aria-labelledby=slots-heading] form";

async function teacherOnStudents(page: Page) {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2093);
  const course = await createCourseFor(teacher.id, yearId, { subject: `재현${crypto.randomUUID().slice(0, 6)}` });
  await loginAsTeacher(page, teacher);
  return `/admin/courses/${course.id}/students`;
}

async function issueTenSlips(page: Page) {
  await expect(page.getByLabel("인원 수", { exact: true })).toBeEnabled();
  await page.getByLabel("인원 수", { exact: true }).fill("10");
  await page.getByRole("button", { name: "코드 발급" }).click();
  await expect(page.getByTestId("code-slip")).toHaveCount(10);
}

// 막는 것: hydration 전에 인원 수를 채워 값은 "10"으로 보이는데 React state는 기본값 25라 25개가 발급되는 것(이슈 #24의 130번 실패), 클릭의 네이티브 GET 제출, 명단 붙여넣기 입력 유실.
test("인원 수 폼과 명단 입력은 JS가 오기 전에는 잠겨 있어 눌러도 문서 이동이 없고, JS가 오면 10을 입력해 10개가 발급된다", async ({ page }) => {
  const path = await teacherOnStudents(page);
  const release = await holdScripts(page);
  const documents = watchDocuments(page);
  try {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await expect(page.getByLabel("인원 수", { exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "코드 발급" })).toBeDisabled();
    await expect(page.getByLabel("붙여넣기 (한 줄에 번호, 이름)")).toBeDisabled();
    await page.getByRole("button", { name: "코드 발급" }).click({ force: true });
    await page.waitForTimeout(500);
    expect(documents, "클릭이 네이티브 폼 제출(문서 이동)을 만들면 안 된다").toEqual([expect.stringMatching(/^GET \/admin\/courses\/[^/]+\/students$/)]);
  } finally {
    release();
  }
  await issueTenSlips(page);
});

// 막는 것: hydration이 막 시작된 순간에도 인원 수 폼이 잠겨 있어야 한다(그 순간의 입력은 React가 값을 추적하기 전이라 state로 가지 않는다).
test("인원 수 폼은 hydration 도중에도 잠겨 있고, 끝나면 10을 입력해 10개가 발급된다", async ({ page }) => {
  const path = await teacherOnStudents(page);
  const release = await holdScripts(page);
  try {
    await page.goto(path, { waitUntil: "domcontentloaded" });
    await watchMidHydration(page, `${SLOT_FORM} button[type=submit]`);
  } finally {
    release();
  }
  await expectMidHydrationLocked(page);
  await issueTenSlips(page);
});

// ───────── 동료 교사 초대 ─────────
// 막는 것: 초대 폼(제어 입력 + onSubmit)도 hydration 전에는 입력·제출이 막힌다.
test("동료 교사 초대 폼은 JS가 오기 전에는 잠겨 있고, JS가 오면 열린다", async ({ page }) => {
  await loginAsTeacher(page, await createTeacherAccount("active", "owner"));
  const release = await holdScripts(page);
  const documents = watchDocuments(page);
  try {
    await page.goto("/admin/teachers", { waitUntil: "domcontentloaded" });
    const form = page.getByRole("region", { name: "동료 교사 초대" });
    await expect(form.getByLabel("이메일")).toBeDisabled();
    await expect(form.getByRole("button", { name: "초대" })).toBeDisabled();
    expect(documents).toHaveLength(1);
  } finally {
    release();
  }
  const form = page.getByRole("region", { name: "동료 교사 초대" });
  await expect(form.getByLabel("이메일")).toBeEnabled();
  await expect(form.getByRole("button", { name: "초대" })).toBeEnabled();
});

// ───────── 서버 렌더 onClick 버튼 (이슈 #42) ─────────
// 막는 것: 서버가 그려 둔 type="button" onClick 버튼을 hydration 전에 누르면 React 처리기가 없어 클릭이 사라진다(대화상자가 안 열린다 등).
// 화면마다 JS 청크를 붙잡은 채 대상 버튼이 모두 잠겼는지 보고, 게이트를 풀면 기존 흐름이 동작하는지 본다.
const uniqueSubject = () => `재현${crypto.randomUUID().slice(0, 6)}`;

test("강좌 목록의 행 버튼은 JS가 오기 전에는 잠겨 있고, JS가 오면 편집 폼과 확인 대화상자가 열린다", async ({ page }) => {
  const owner = await createTeacherAccount("active", "owner");
  const writable = await createCourseFor(owner.id, await ensureSchoolYear(2093), { subject: uniqueSubject() });
  const rememberCourse = await createCourseFor(owner.id, await ensureSchoolYear(2091, true), { subject: uniqueSubject(), rememberEnabled: true });
  await loginAsTeacher(page, owner);
  const editButton = page.getByRole("button", { name: `${courseLabel(writable)} 수정`, exact: true });
  const yearButton = page.getByRole("button", { name: "2093학년도 읽기 전용으로 바꾸기", exact: true });
  const rememberButton = page.getByRole("button", { name: `${courseLabel(rememberCourse)} 자동 로그인 끄기`, exact: true });

  const release = await holdScripts(page);
  try {
    await page.goto("/admin/courses", { waitUntil: "domcontentloaded" });
    await expect(editButton).toBeDisabled();
    await expect(yearButton).toBeDisabled();
    await expect(rememberButton).toBeDisabled();
  } finally {
    release();
  }

  await editButton.click();
  const form = page.getByRole("form", { name: `${courseLabel(writable)} 수정` });
  await expect(form).toBeVisible();
  await form.getByRole("button", { name: "취소" }).click();

  const dialog = page.getByRole("dialog");
  await yearButton.click();
  await expect(dialog.getByRole("heading", { name: "2093학년도를 읽기 전용으로 바꿀까요?" })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toBeHidden();

  await rememberButton.click();
  await expect(dialog.getByRole("heading", { name: `${courseLabel(rememberCourse)}의 자동 로그인을 끌까요?` })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(dialog).toBeHidden();
});

test("명단의 행 버튼과 로그인 잠금 카드의 다시 확인은 JS가 오기 전에는 잠겨 있고, JS가 오면 동작한다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const yearId = await ensureSchoolYear(2093);
  const course = await createCourseFor(teacher.id, yearId, { subject: uniqueSubject() });
  await createCourseFor(teacher.id, yearId, { subject: course.subject, classNo: 2 }); // 이동 대상이 있어야 이동 버튼이 켜진다
  await addStudentsTo(course.id, [1, 2]);
  const db = createTestDb();
  try {
    await db.student.updateMany({ where: { courseId: course.id, number: 2 }, data: { status: "inactive" } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  let lockChecks = 0;
  page.on("request", (request) => {
    if (request.method() === "GET" && request.url().endsWith(`/api/admin/courses/${course.id}/login-lock`)) lockChecks++;
  });
  const reissue = page.getByRole("button", { name: "1번 재발급", exact: true });
  const move = page.getByRole("button", { name: "1번 강좌 이동", exact: true });
  const deactivate = page.getByRole("button", { name: "1번 비활성화", exact: true });
  const activate = page.getByRole("button", { name: "2번 활성화", exact: true });
  const recheck = page.getByRole("button", { name: "다시 확인" });

  const release = await holdScripts(page);
  try {
    await page.goto(`/admin/courses/${course.id}/students`, { waitUntil: "domcontentloaded" });
    for (const button of [reissue, move, deactivate, activate, recheck]) await expect(button).toBeDisabled();
  } finally {
    release();
  }

  const dialog = page.getByRole("dialog");
  for (const [button, title] of [
    [reissue, "1번 코드를 재발급할까요?"],
    [move, "1번을 다른 강좌로 옮길까요?"],
    [deactivate, "1번을 비활성화할까요?"],
  ] as const) {
    await button.click();
    await expect(dialog.getByRole("heading", { name: title })).toBeVisible();
    await dialog.getByRole("button", { name: "취소" }).click();
    await expect(dialog).toBeHidden();
  }

  await activate.click();
  await expect(page.getByTestId("panel-message")).toHaveText("2번을 다시 활성화했습니다.");

  await expect(page.getByTestId("lock-status")).not.toHaveText("확인하는 중입니다."); // 마운트 때 한 번 확인한다
  expect(lockChecks).toBe(1);
  await recheck.click();
  await expect.poll(() => lockChecks).toBe(2);
});

test("교사 목록의 행 버튼은 JS가 오기 전에는 잠겨 있고, JS가 오면 확인 대화상자가 열린다", async ({ page }) => {
  const other = await createTeacherAccount("active");
  await loginAsTeacher(page, await createTeacherAccount("active", "owner"));
  const reset = page.getByRole("button", { name: `${other.email} 임시 비밀번호 재발급`, exact: true });
  const disable = page.getByRole("button", { name: `${other.email} 비활성화`, exact: true });

  const release = await holdScripts(page);
  try {
    await page.goto("/admin/teachers", { waitUntil: "domcontentloaded" });
    await expect(reset).toBeDisabled();
    await expect(disable).toBeDisabled();
  } finally {
    release();
  }

  const dialog = page.getByRole("dialog");
  for (const [button, title] of [
    [reset, "임시 비밀번호를 다시 발급할까요?"],
    [disable, "교사 계정을 비활성화할까요?"],
  ] as const) {
    await button.click();
    await expect(dialog.getByRole("heading", { name: title })).toBeVisible();
    await dialog.getByRole("button", { name: "취소" }).click();
    await expect(dialog).toBeHidden();
  }
});

test("학생 화면의 셸 버튼과 로그인 안내 버튼은 JS가 오기 전에는 잠겨 있고, JS가 오면 동작한다", async ({ page }, testInfo) => {
  const student = await createStudent();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(/\/courses\//);
  const sidebar = page.locator("#app-sidebar");
  // 서버 렌더에서는 폭을 몰라 "펼치기"로 그려지고 hydration 뒤 "접기"로 바뀐다
  const collapse = page.getByRole("button", { name: /^사이드바 (접기|펼치기)$/ });
  const logout = page.getByRole("button", { name: "로그아웃" });
  const menu = page.getByRole("button", { name: "메뉴", exact: true, includeHidden: true }); // 768px 이상에서는 감춰진 햄버거
  const notMe = page.getByRole("button", { name: "내가 아니에요" });
  const confirm = page.getByRole("button", { name: "맞아요" });

  const release = await holdScripts(page);
  try {
    await page.goto(`/courses/${student.courseId}?notice=signed-in`, { waitUntil: "domcontentloaded" });
    for (const button of [collapse, logout, menu, notMe, confirm]) await expect(button).toBeDisabled();
  } finally {
    release();
  }

  await collapse.click();
  await expect(sidebar).toHaveCSS("width", "64px");

  await confirm.click();
  await expect(page.getByRole("region", { name: "안내", exact: true })).toBeHidden();

  const viewport = testInfo.project.use.viewport!;
  await page.setViewportSize({ width: 600, height: 800 });
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize(viewport);

  await logout.click();
  await page.waitForURL(/\/login/);
});

test("학생 로그인 화면의 다른 학생으로 로그인은 JS가 오기 전에는 잠겨 있고, JS가 오면 이 기기의 로그인을 폐기한다", async ({ page }) => {
  const switchStudent = page.getByRole("button", { name: "다른 학생으로 로그인" });
  const release = await holdScripts(page);
  try {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(switchStudent).toBeDisabled();
  } finally {
    release();
  }

  const loggedOut = page.waitForResponse((response) => response.url().endsWith("/api/auth/logout"));
  await switchStudent.click();
  expect((await loggedOut).ok()).toBe(true);
  await expect(page.getByLabel("개별 코드")).toBeVisible();
});

// 이슈 #78: 이 기기의 로그인 확인(remember) 응답이 오면 화면이 "확인 중"에서 입력 폼으로 바뀌고, 버튼이 아래로 밀린다.
// 손가락이 버튼을 누르고 있는 사이에 밀리면 뗄 때의 대상이 달라 click이 일어나지 않고 눌림이 조용히 사라진다(로그아웃 요청이 나가지 않는다).
// 일반 click은 눌림과 뗌 사이가 몇 ms라 드물게만 걸린다. 눌러 둔 채로 remember 응답을 보내 그 순간을 결정적으로 만든다.
test("학생 로그인 화면의 다른 학생으로 로그인은 누르고 있는 사이에 확인이 끝나도 눌림이 유실되지 않는다", async ({ page }) => {
  let releaseRemember!: () => void;
  const rememberGate = new Promise<void>((resolve) => (releaseRemember = resolve));
  await page.route("**/api/auth/remember", async (route) => {
    await rememberGate;
    await route.continue();
  });
  await page.goto("/login");
  const switchStudent = page.getByRole("button", { name: "다른 학생으로 로그인" });
  await expect(switchStudent).toBeEnabled();
  await page.evaluate(() => {
    document.addEventListener("pointerdown", () => ((window as unknown as { __down: boolean }).__down = true), true);
  });

  const rememberAnswered = page.waitForResponse((response) => response.url().endsWith("/api/auth/remember"));
  const loggedOut = page.waitForResponse((response) => response.url().endsWith("/api/auth/logout"), { timeout: 30_000 });
  loggedOut.catch(() => undefined); // 아래에서 기다리기 전에 시간 초과가 나도 처리되지 않은 거부로 남지 않게 한다
  const pressed = switchStudent.click({ delay: 2_000 }); // 눌렀다가 2초 뒤에 뗀다
  await page.waitForFunction(() => (window as unknown as { __down?: boolean }).__down);
  releaseRemember(); // 누르고 있는 동안 remember 응답(401)이 온다
  await rememberAnswered;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))); // 응답을 받은 화면이 그려질 때까지
  await pressed;

  expect((await loggedOut).ok()).toBe(true);
  await expect(page.getByLabel("개별 코드")).toBeVisible();
});

// 이슈 #78 구조 시험: 학생 로그인 화면은 하이드레이션 전, 확인 중, 로그아웃 실패, 폼 어느 상태에서도 "다른 학생으로 로그인" 버튼이 같은 요소·같은 좌표에 머문다.
// 눌림이 어느 틱에 오든 전환이 버튼을 밀거나 새로 만들지 않으므로 눌림이 다른 대상에 떨어질 수 없다(setState→커밋 사이 틈 포함).

/** remember 응답을 release() 전까지 붙잡는다. */
async function holdRemember(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/auth/remember", async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

/** 버튼에 표식을 달고, 이후 매 프레임의 위치·크기를 모은다(하이드레이션 순간의 이동까지 잡는다). */
async function trackSwitchButton(page: Page) {
  await page.evaluate(() => {
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "다른 학생으로 로그인")!;
    (button as unknown as { __mark: boolean }).__mark = true;
    const rects = new Set<string>();
    (window as unknown as { __rects: () => string[] }).__rects = () => [...rects];
    const tick = () => {
      const r = button.getBoundingClientRect();
      rects.add(`${r.x},${r.y},${r.height}`); // 너비는 웹폰트가 들어올 때 글자 폭만큼 달라지므로(밀림이 아님) 왼쪽 위 좌표와 높이를 본다
      requestAnimationFrame(tick);
    };
    tick();
  });
}

const sameSwitchButton = (page: Page) =>
  page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")].filter((b) => b.textContent === "다른 학생으로 로그인");
    return buttons.length === 1 && (buttons[0] as unknown as { __mark?: boolean }).__mark === true;
  });

const switchButtonRects = (page: Page) => page.evaluate(() => (window as unknown as { __rects: () => string[] }).__rects());

test("학생 로그인 화면은 서버 HTML에 form·input이 없고, 하이드레이션 전후와 확인 중·로그아웃 실패·폼에서 다른 학생으로 로그인 버튼이 같은 요소·같은 자리에 있다", async ({ page }) => {
  const releaseRemember = await holdRemember(page);
  const releaseScripts = await holdScripts(page);
  const switchStudent = page.getByRole("button", { name: "다른 학생으로 로그인" });
  try {
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    // 하이드레이션 전(서버 HTML): 입력·제출 수단이 없다. Enter로 코드 평문이 문서 POST로 실릴 길이 없다.
    await expect(page.locator("form")).toHaveCount(0);
    await expect(page.locator("input")).toHaveCount(0);
    await expect(switchStudent).toBeDisabled();
    await trackSwitchButton(page);
  } finally {
    releaseScripts();
  }

  // 하이드레이션 뒤, 확인 중
  await expect(switchStudent).toBeEnabled();
  await expect(page.locator("form")).toHaveCount(1);
  await expect(page.locator("#code")).toBeHidden();

  // 로그아웃 실패 상태: 확인 중 화면에 머물고 입력란은 열리지 않는다
  await page.route("**/api/auth/logout", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "x" } }) }),
  );
  await switchStudent.click();
  releaseRemember(); // 누른 쪽이 remember 시도의 끝을 기다린다. 누른 뒤에 풀면 응답이 화면을 바꾸지 못하고(취소됨) 로그아웃 실패만 남는다
  await expect(page.getByRole("alert").filter({ hasText: "로그아웃하지 못했습니다" })).toBeVisible();
  await expect(page.locator("#code")).toBeHidden();
  expect(await sameSwitchButton(page)).toBe(true);

  // 폼 상태: 로그아웃이 되면 입력란이 열리고 포커스를 받는다
  await page.unroute("**/api/auth/logout");
  await switchStudent.click();
  await expect(page.locator("#code")).toBeVisible();
  await expect(page.locator("#code")).toBeFocused();

  expect(await sameSwitchButton(page)).toBe(true);
  expect(await switchButtonRects(page)).toHaveLength(1); // 어느 프레임에서도 위치·크기가 달라지지 않았다
});

test("학생 로그인 화면은 확인 중에서 폼으로 바뀌어도 버튼이 같은 요소·같은 자리에 있고, 확인 중에는 입력 수단이 보이지도 포커스를 받지도 못한다", async ({ page }) => {
  const releaseRemember = await holdRemember(page);
  await page.goto("/login");
  const switchStudent = page.getByRole("button", { name: "다른 학생으로 로그인" });
  const code = page.locator("#code");
  await expect(switchStudent).toBeEnabled();
  await expect(page.getByText("이 기기에 저장된 로그인을 확인하는 중입니다.")).toBeVisible();

  // 확인 중: 입력란·체크박스·제출 버튼·교사 로그인 링크는 보이지 않고 접근성 트리에도 없다
  await expect(code).toBeHidden();
  await expect(page.getByRole("textbox", { name: "개별 코드" })).toHaveCount(0); // getByLabel은 숨은 요소도 찾으므로 역할로 본다
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "들어가기" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "교사 로그인" })).toHaveCount(0);

  // 포커스를 직접 주거나 Tab으로 돌아도 숨은 컨트롤에는 닿지 않는다
  const hiddenFocused = await page.evaluate(() => {
    const control = document.querySelector<HTMLElement>("#code, input, a[href='/admin/login'], button[type='submit']");
    control?.focus();
    return control !== null && document.activeElement === control;
  });
  expect(hiddenFocused).toBe(false);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    const active = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el === null || el === document.body ? "body" : `${el.tagName}|${el.getAttribute("type")}|${el.getAttribute("href")}|${el.id}`;
    });
    // 본문, "다른 학생으로 로그인", 개인정보 처리 안내 링크(이슈 185: 입력 수단이 아니고 늘 있다)뿐
    expect(active).toMatch(/^(body|BUTTON\|button\|null\||A\|null\|\/privacy\|)$/);
  }

  await trackSwitchButton(page);
  const privacy = page.getByRole("link", { name: "개인정보 처리 안내" });
  await page.evaluate(() => document.fonts.ready);
  await privacy.evaluate((el) => el.setAttribute("data-mark", "1"));
  const privacyBefore = (await privacy.boundingBox())!;
  const answered = page.waitForResponse((response) => response.url().endsWith("/api/auth/remember"));
  releaseRemember();
  await answered;
  await expect(code).toBeVisible();

  expect(await sameSwitchButton(page)).toBe(true);
  expect(await switchButtonRects(page)).toHaveLength(1);
  await expect(code).toBeFocused();
  // 안내 링크도 같은 요소·같은 자리다(누르는 사이에 화면이 바뀌어도 눌림이 유실되지 않는다, 이슈 #78)
  await expect(privacy).toHaveAttribute("data-mark", "1");
  const privacyAfter = (await privacy.boundingBox())!;
  expect([privacyAfter.x, privacyAfter.y]).toEqual([privacyBefore.x, privacyBefore.y]);
});

// 터치(tap) 경로 동작 확인: 탭하는 순간 remember 응답을 풀어 줘도 로그아웃되고 입력란이 열린다. 터치 기기가 아닌 프로젝트(크롬북)에서는 건너뛴다.
// 이 시험은 눌림~뗌 사이 전환 유실을 가려내지 못한다: 원본 폼(96ba89d)에서도 WebKit의 tap은 눌림과 뗌이 붙어 전달돼 통과했다(눌림 처리 중 페이지를 멈춰
// 응답을 먼저 처리시켜도 마찬가지였다). 그 유실의 판별은 위의 "누른 채" 시험과 구조 시험이 맡는다.
test("학생 로그인 화면의 다른 학생으로 로그인은 탭으로 눌러도 로그아웃되고 입력란이 열린다", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "터치 기기 프로젝트에서만");
  const releaseRemember = await holdRemember(page);
  await page.goto("/login");
  const switchStudent = page.getByRole("button", { name: "다른 학생으로 로그인" });
  await expect(switchStudent).toBeEnabled();
  const loggedOut = page.waitForResponse((response) => response.url().endsWith("/api/auth/logout"), { timeout: 30_000 });
  loggedOut.catch(() => undefined);
  const tapped = switchStudent.tap();
  releaseRemember();
  await tapped;
  expect((await loggedOut).ok()).toBe(true);
  await expect(page.getByLabel("개별 코드")).toBeVisible();
});
