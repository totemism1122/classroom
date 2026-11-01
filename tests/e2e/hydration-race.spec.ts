import { expect, test, type Page } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createTestDb } from "../db/helpers";
import { createCourseFor, createStudent, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 이슈 #24 회귀 시험: hydration(React가 서버 렌더 DOM에 이벤트 처리를 붙이는 일)이 끝나기 전의 상호작용이 입력 유실로 이어지지 않는다.
// 자연 발생을 기다리지 않고 JS 청크 응답을 붙잡거나(게이트) 렌더 직후 이벤트를 보내 그 순간을 결정적으로 만든다.
//
// 막으려는 실패 세 가지 (모두 같은 원인: hydration 전·effect 등록 전 상호작용이 React에 닿지 않는다)
//  1) 셸의 [ 키: 사이드바가 화면에 붙은 뒤 useEffect로 리스너가 달리기까지 25~130ms 동안 키가 사라진다.
//  2) 관리 폼의 제어 입력: hydration 전에 채운 값은 React state에 반영되지 않는다(기본값으로 제출되거나 필수 검증에 걸린다).
//  3) 관리 폼의 제출: hydration 전에 누르면 브라우저 기본 동작(GET 이동)이 되어 화면 상태가 초기화된다.
// 2)·3)은 hydration 전에 폼 입력·버튼을 잠가(useHydrated + fieldset disabled) 막는다.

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
  const student = await createStudent();
  await page.addInitScript(() => {
    const w = window as unknown as { __kd: number };
    w.__kd = 0;
    const add = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
      if (this === window && type === "keydown") w.__kd++;
      return add.call(this, type, listener, options);
    };
  });
  await page.goto("/login");
  await page.getByLabel("개별 코드").waitFor(); // 로그인 폼은 hydration과 remember 확인이 끝나야 나타난다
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
  await page.getByLabel("개별 코드").fill(student.code);
  await page.waitForURL(/\/courses\//);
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
