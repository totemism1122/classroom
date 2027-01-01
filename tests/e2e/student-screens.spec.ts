import { expect, test, type Page } from "@playwright/test";
import { createStudent, type TestStudent } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// 학생 화면 E2E (이슈 #8): 로그인 화면 → 강좌 홈, 오류 안내, 공용 기기(remember) 시나리오, 보호 페이지 접근.
// 쿠키는 addCookies로 넣지 않는다. 실제 로그인 응답의 Set-Cookie를 브라우저가 저장·전송하는 경로만 쓴다(ADR 0011).

// 로그인(Argon2id)부터 시작하는 시험이 많아, 부하가 큰 PC의 WebKit에서는 기본 30초가 빠듯하다.
test.describe.configure({ timeout: 60_000 });

const SESSION = "__Host-classroom_session";
const REMEMBER = "__Host-classroom_remember";

const codeInput = (page: Page) => page.getByLabel("개별 코드");
const submitButton = (page: Page) => page.getByRole("button", { name: "들어가기" });
const loginError = (page: Page) => page.locator("#login-error");

// 8자가 되면 자동 제출된다(기획서 4.1). "이 기기 기억"은 코드보다 먼저 고른다.
async function loginThroughForm(page: Page, student: TestStudent, options: { remember?: boolean } = {}) {
  await page.goto("/login");
  if (options.remember) await page.getByLabel("이 기기 기억").check();
  await codeInput(page).fill(student.code);
  await page.waitForURL(/\/courses\//);
}

const cookieNames = async (page: Page) => (await page.context().cookies()).map((c) => c.name);

/** 로그인 POST 요청 수를 센다(중복 제출 검사용). */
function countLoginRequests(page: Page): { count: () => number } {
  let n = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/auth/student") && request.method() === "POST") n++;
  });
  return { count: () => n };
}

test("코드는 대문자로 보이고 7자에서는 제출되지 않으며, 8자가 되면 자동으로 강좌 홈으로 간다", async ({ page }) => {
  const student = await createStudent();
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "학생 로그인" })).toBeVisible();
  // 기기 기억 체크박스가 코드 입력란보다 위에 있다
  const boxY = (await page.getByLabel("이 기기 기억").boundingBox())!.y;
  const inputY = (await codeInput(page).boundingBox())!.y;
  expect(boxY).toBeLessThan(inputY);
  const requests = countLoginRequests(page);

  // 소문자·공백·하이픈은 정리된다(붙여넣기도 같은 경로). 7자까지는 보내지 않는다.
  const seven = student.code.slice(0, 7);
  await codeInput(page).fill(`${seven.slice(0, 4).toLowerCase()}- ${seven.slice(4).toLowerCase()}`);
  await expect(codeInput(page)).toHaveValue(seven);
  await page.waitForTimeout(1000);
  expect(requests.count()).toBe(0);
  await expect(page).toHaveURL(/\/login$/);

  // 마지막 한 글자를 치면 곧바로 제출된다
  await codeInput(page).press(student.code.slice(7).toLowerCase());
  await page.waitForURL(`**/courses/${student.courseId}`);
  await expect(page.getByRole("heading", { name: "수학 1학년 1반" })).toBeVisible();
  await expect(page.getByText(`${student.number}번`).first()).toBeVisible();
  expect(requests.count()).toBe(1);
  // 기기 기억을 고르지 않았으니 안내 배너와 remember 쿠키가 없다
  await expect(page.getByText("학생으로 들어왔습니다")).toHaveCount(0);
  expect(await cookieNames(page)).not.toContain(REMEMBER);

  expect(await cookieNames(page)).toContain(SESSION);
  expect(await page.evaluate(() => document.cookie)).toBe(""); // HttpOnly
  expect((await pageFetch(page, "/api/me")).status).toBe(200);
});

test("붙여넣어 8자가 되고 곧바로 Enter를 눌러도 한 번만 제출한다", async ({ page }) => {
  const student = await createStudent();
  await page.goto("/login");
  const requests = countLoginRequests(page);
  // 로그인 요청을 Enter를 누를 때까지 붙잡는다. 붙잡지 않으면 응답이 먼저 와 화면이 넘어가고, Enter는 사라진 입력란을 기다리다 시간을 넘긴다(이슈 186).
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/auth/student**", async (route) => {
    await held;
    await route.continue();
  });
  await codeInput(page).fill(student.code); // 붙여넣기와 같다: 한 번에 8자
  await codeInput(page).press("Enter"); // 요청 중에 제출 시도
  release();
  await page.waitForURL(`**/courses/${student.courseId}`);
  expect(requests.count()).toBe(1);
});

test("이 기기 기억을 먼저 켜고 코드를 입력하면 remember 쿠키가 발급된다", async ({ page }) => {
  const student = await createStudent();
  await loginThroughForm(page, student, { remember: true });
  expect(await cookieNames(page)).toContain(REMEMBER);
});

test("틀린 코드는 일반 실패 문구, 코드에 없는 글자는 서버에 보내기 전에 안내한다", async ({ page }) => {
  await page.goto("/login");
  const requests = countLoginRequests(page);

  await codeInput(page).fill("ABCD2340"); // 0은 코드 글자가 아니다: 8자가 되어도 보내지 않는다
  await expect(loginError(page)).toContainText("0, O, 1, I, L");
  await submitButton(page).click();
  await expect(loginError(page)).toContainText("0, O, 1, I, L");
  await codeInput(page).fill("ABC");
  await submitButton(page).click();
  await expect(loginError(page)).toHaveText("코드 8자를 입력해 주세요.");
  expect(requests.count()).toBe(0);

  await codeInput(page).fill("ZZZZ2222"); // 형식이 맞는 8자: 자동 제출
  await expect(loginError(page)).toHaveText("코드를 다시 확인해 주세요.");
  await expect(loginError(page)).toHaveAttribute("role", "alert"); // 스크린리더에 바로 읽힌다
  expect(requests.count()).toBe(1);
  expect(await cookieNames(page)).not.toContain(SESSION);
  await expect(page).toHaveURL(/\/login$/);
});

test("실패한 뒤 같은 값으로 자동 반복 제출하지 않고, 고쳐서 다시 8자가 되면 한 번 더 제출한다", async ({ page }) => {
  await page.goto("/login");
  const requests = countLoginRequests(page);

  await codeInput(page).fill("ZZZZ2222");
  await expect(loginError(page)).toHaveText("코드를 다시 확인해 주세요.");
  await page.waitForTimeout(1500);
  expect(requests.count()).toBe(1); // 입력값은 그대로 두고, 루프로 다시 보내지 않는다
  await expect(codeInput(page)).toHaveValue("ZZZZ2222");

  await codeInput(page).press("Backspace"); // 실패한 값이 선택돼 있어 전체가 지워진다 -> 8자 미만 -> 오류도 치워진다
  await expect(loginError(page)).toHaveText("");
  await codeInput(page).fill("ZZZZ2223"); // 다시 8자: 한 번 더
  // 첫 응답이 기기 키를 내려줬으므로 여기부터 세고 남은 횟수를 말한다(이슈 287).
  await expect(loginError(page)).toHaveText("코드를 다시 확인해 주세요. 이 기기에서 4번 더 틀리면 15분 동안 로그인할 수 없습니다.");
  expect(requests.count()).toBe(2);
});

test("실패가 쌓이면 429 안내에 기다릴 시간이 나온다", async ({ page }) => {
  await page.goto("/login");
  await expect(codeInput(page)).toBeVisible();
  const requests = countLoginRequests(page);

  // 기기 키 기준 15분에 실패 5회까지(ADR 0012). 이 브라우저는 새 컨텍스트라 다른 시험과 기기 키를 나누지 않는다.
  // 기기 키(did 쿠키)는 첫 응답이 내려주므로 첫 실패는 기기 행에 세어지지 않는다: 실패 응답 6번 뒤 7번째 시도가 429다.
  // 같은 값은 자동으로 다시 제출되지 않으므로 매번 비웠다가 다시 입력한다.
  let locked = false;
  let failures = 0;
  const shown: string[] = [];
  for (let attempt = 0; attempt < 8 && !locked; attempt++) {
    await codeInput(page).fill("");
    await codeInput(page).fill("ZZZZ2222");
    await expect(loginError(page)).toContainText(/코드를 다시 확인해 주세요|시도 횟수가 많습니다/);
    locked = ((await loginError(page).textContent()) ?? "").includes("시도 횟수가 많습니다");
    if (!locked) {
      failures++;
      shown.push((await loginError(page).textContent()) ?? "");
    }
    await expect(submitButton(page)).toBeEnabled();
  }
  expect(locked).toBe(true);
  expect(failures).toBe(6);
  expect(shown.at(-2)).toContain("1번 더 틀리면");
  expect(shown.at(-1)).toContain("이제 이 기기에서 15분 동안");
  await expect(loginError(page)).toHaveText(/시도 횟수가 많습니다\. \d+(분|초) 뒤에 다시 시도해 주세요\./);

  // 429 뒤에도 같은 값을 자동으로 다시 보내지 않는다
  const before = requests.count();
  await page.waitForTimeout(1500);
  expect(requests.count()).toBe(before);
});

test("로그아웃하면 보호 페이지는 로그인 화면으로 보낸다", async ({ page }) => {
  const student = await createStudent();
  await loginThroughForm(page, student);

  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL(/\/login$/);
  await expect(codeInput(page)).toBeVisible();
  expect((await pageFetch(page, "/api/me")).status).toBe(401);

  await page.goto(`/courses/${student.courseId}`);
  await page.waitForURL(/\/login$/);
  await expect(codeInput(page)).toBeVisible();
});

test("로그인하지 않았거나 다른 강좌면 보호 페이지에서 로그인 화면으로 간다", async ({ page }) => {
  await page.goto("/courses/00000000-0000-4000-8000-000000000000");
  await page.waitForURL(/\/login$/);

  // 다른 강좌의 학생은 같은 응답(403)이라 존재 여부를 알 수 없다. 로그인 화면은 이미 로그인한 학생을 자기 강좌 홈으로 돌려보낸다.
  const student = await createStudent("remember");
  await loginThroughForm(page, student);
  await page.goto(`/courses/${process.env.E2E_NO_REMEMBER_COURSE_ID}`);
  await page.waitForURL(`**/courses/${student.courseId}?notice=signed-in`);
  await expect(page.getByRole("heading", { name: "수학 1학년 1반" })).toBeVisible();
});

test("이미 로그인한 학생이 로그인 화면을 열면 자기 강좌 홈으로 가고, 내가 아니에요로 로그아웃할 수 있다", async ({ page }) => {
  const student = await createStudent();
  await loginThroughForm(page, student, { remember: true });
  await page.goto("/login");
  await page.waitForURL(`**/courses/${student.courseId}?notice=signed-in`);
  // 공용 기기: 앞 학생이 탭만 닫고 떠났을 수 있으므로 안내와 되돌리기가 뜬다
  await expect(page.getByText(`${student.number}번 학생으로 로그인되어 있습니다.`)).toBeVisible();
  expect((await pageFetch(page, "/api/me")).status).toBe(200);

  await page.getByRole("button", { name: "내가 아니에요" }).click();
  await page.waitForURL(/\/login$/);
  await expect(codeInput(page)).toBeVisible(); // 다시 강좌 홈으로 보내지지 않는다
  expect((await pageFetch(page, "/api/me")).status).toBe(401);
  expect(await cookieNames(page)).not.toContain(REMEMBER); // remember도 폐기
});

test("공용 기기: remember로 자동 로그인되면 안내가 뜨고, 내가 아니에요를 누르면 remember가 폐기된다", async ({ page, context }) => {
  const student = await createStudent();
  await loginThroughForm(page, student, { remember: true });
  expect(await cookieNames(page)).toContain(REMEMBER);

  // 이전 학생이 로그아웃하지 않고 떠났고 세션이 끝난 상황(브라우저를 닫았다 연 것과 같다)
  await context.clearCookies({ name: SESSION });
  await page.goto("/login");
  await page.waitForURL(`**/courses/${student.courseId}?notice=auto-login`);
  await expect(page.getByText(`${student.number}번 학생으로 들어왔습니다.`)).toBeVisible();
  expect((await pageFetch(page, "/api/me")).status).toBe(200);

  await page.getByRole("button", { name: "내가 아니에요" }).click();
  await page.waitForURL(/\/login$/);
  await expect(codeInput(page)).toBeVisible(); // 다시 자동 로그인되지 않는다
  await expect(page).toHaveURL(/\/login$/);

  expect(await cookieNames(page)).not.toContain(REMEMBER);
  expect(await cookieNames(page)).not.toContain(SESSION);
  expect((await pageFetch(page, "/api/me")).status).toBe(401);
  expect((await pageFetch(page, "/api/auth/remember", { method: "POST", body: {} })).status).toBe(401);
});

test("자동 로그인 안내의 맞아요는 안내만 닫는다", async ({ page, context }) => {
  const student = await createStudent();
  await loginThroughForm(page, student, { remember: true });
  await context.clearCookies({ name: SESSION });
  await page.goto("/login");
  await page.waitForURL(/notice=auto-login/);
  await page.getByRole("button", { name: "맞아요" }).click();
  await expect(page.getByText("학생으로 들어왔습니다")).toHaveCount(0);
  await expect(page).not.toHaveURL(/notice=/); // 새로고침해도 다시 뜨지 않도록 주소에서도 지운다
  expect((await pageFetch(page, "/api/me")).status).toBe(200);
});

test("다른 학생으로 로그인: remember 확인 중에 누르면 로그아웃(remember 폐기)을 먼저 하고 입력란을 연다", async ({ page, context }) => {
  const student = await createStudent();
  await loginThroughForm(page, student, { remember: true });
  await context.clearCookies({ name: SESSION });

  // remember 응답을 붙잡아 "확인 중" 화면에서 누를 시간을 만든다(고정 지연이 아니라 게이트: 부하가 큰 PC에서 클릭 준비가 길어져도 응답이 먼저 오지 않는다).
  // 누른 뒤에 풀어 준다. 늦게 도착한 성공 응답으로 이동하면 안 된다.
  let releaseRemember!: () => void;
  const rememberGate = new Promise<void>((resolve) => (releaseRemember = resolve));
  await page.route("**/api/auth/remember", async (route) => {
    await rememberGate;
    await route.continue();
  });
  await page.goto("/login");
  await page.getByRole("button", { name: "다른 학생으로 로그인" }).click();
  releaseRemember();
  await expect(codeInput(page)).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(/\/login$/);

  expect(await cookieNames(page)).not.toContain(REMEMBER);
  expect(await cookieNames(page)).not.toContain(SESSION);
  await page.unroute("**/api/auth/remember");
  expect((await pageFetch(page, "/api/auth/remember", { method: "POST", body: {} })).status).toBe(401);
});

test("다른 학생으로 로그인: 로그아웃이 실패하면 오류를 보여 주고 입력란을 지우지 않는다", async ({ page }) => {
  await page.goto("/login");
  await expect(codeInput(page)).toBeVisible();
  await page.route("**/api/auth/logout", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "x" } }) }),
  );

  await codeInput(page).fill("ABCD234");
  await page.getByRole("button", { name: "다른 학생으로 로그인" }).click();
  await expect(loginError(page)).toHaveText("로그아웃하지 못했습니다. 다시 시도해 주세요.");
  await expect(codeInput(page)).toHaveValue("ABCD234");

  // 다시 누르면 이번에는 성공해 입력란이 비워진다
  await page.unroute("**/api/auth/logout");
  await page.getByRole("button", { name: "다른 학생으로 로그인" }).click();
  await expect(codeInput(page)).toHaveValue("");
  await expect(loginError(page)).toHaveText("");
});

test("기기 기억을 쓰지 않는 강좌는 로그인은 되고 안내가 뜬다", async ({ page }) => {
  const student = await createStudent("no-remember");
  await loginThroughForm(page, student, { remember: true });
  await expect(page).toHaveURL(/notice=remember-off/);
  await expect(page.getByText("이 강좌는 기기 기억을 쓰지 않습니다.")).toBeVisible();
  expect(await cookieNames(page)).not.toContain(REMEMBER);
});

test("터치 대상은 44px 이상이고 키보드 포커스가 보인다", async ({ page }) => {
  const student = await createStudent();
  await page.goto("/login");
  await expect(codeInput(page)).toBeFocused();
  await expect(codeInput(page)).toHaveCSS("outline-style", "solid");

  const targets = [codeInput(page), submitButton(page), page.getByRole("button", { name: "다른 학생으로 로그인" }), page.getByRole("navigation", { name: "로그인 종류" }).getByRole("link", { name: "교사" })];
  for (const target of targets) {
    const box = await target.boundingBox();
    expect(box, "보이는 요소여야 한다").not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(44 - 0.5);
  }
  // 체크박스 줄(라벨 전체)이 눌린다
  const row = page.locator("label", { hasText: "이 기기 기억" });
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44 - 0.5);

  await loginThroughForm(page, student);
  for (const target of [page.getByRole("link", { name: "강좌 홈" }), page.getByRole("button", { name: "로그아웃" })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44 - 0.5);
  }
});
