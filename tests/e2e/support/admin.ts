import { request as httpsRequest, Agent } from "node:https";
import { expect, type Browser, type BrowserContext, type Page, type TestInfo } from "@playwright/test";
import type { TestTeacher } from "./fixtures";

// 관리자 화면 시험이 함께 쓰는 도구.

/** 이메일·비밀번호로 실제 로그인한다(쿠키는 로그인 응답의 Set-Cookie만, addCookies 없음). 하이드레이션 전에는 제출 버튼이 막혀 있어 클릭이 기다린다. */
export async function loginAsTeacher(page: Page, teacher: TestTeacher): Promise<void> {
  await page.goto("/admin/login");
  await page.getByLabel("이메일").fill(teacher.email);
  await page.getByLabel("비밀번호").fill(teacher.password);
  await page.getByRole("button", { name: "로그인" }).click();
  await page.waitForURL(/\/admin$/);
}

/** 새 기기(새 브라우저 컨텍스트)에서 코드로 학생 로그인을 시도한다. 성공하면 강좌 홈 페이지를 돌려준다. */
export async function tryStudentLogin(browser: Browser, baseURL: string, code: string, testInfo: TestInfo): Promise<{ ok: boolean; page: Page; close: () => Promise<void> }> {
  const context = await newGuestContext(browser, baseURL, testInfo);
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(code); // 8자가 되면 자동 제출된다
  const outcome = await Promise.race([
    page.waitForURL(/\/courses\//).then(() => "ok" as const),
    page.locator("#login-error").filter({ hasText: /\S/ }).waitFor().then(() => "fail" as const),
  ]);
  return { ok: outcome === "ok", page, close: () => context.close() };
}

/**
 * 시험 전용 접속 IP(198.19.0.0/16, RFC 2544). 워커 번호(parallelIndex)로 정해 병렬 워커끼리 겹치지 않고, 무작위가 아니라 실행마다 같다.
 * admin-login-lock.spec이 잠그는 198.18.x.x와도 겹치지 않는다. slot은 한 워커 안에서 IP를 나눠 써야 할 때 고른다(1~254).
 */
export const workerClientIp = (testInfo: TestInfo, slot = 1): string => `198.19.${testInfo.parallelIndex}.${slot}`;

/**
 * 프로젝트(iPad·크롬북)의 화면·기기 설정. `browser.newContext`는 프로젝트의 use를 물려받지 않아 직접 만든 컨텍스트가 기본 1280×720 데스크톱이 되므로 여기서 넘긴다.
 * baseURL·ignoreHTTPSErrors 같은 하네스 옵션은 그대로 두고 화면·기기 값만 옮긴다.
 */
export function projectDevice(testInfo: TestInfo) {
  const { viewport, userAgent, isMobile, hasTouch, deviceScaleFactor } = testInfo.project.use;
  return { viewport, userAgent, isMobile, hasTouch, deviceScaleFactor };
}

/** 새 기기(새 브라우저 컨텍스트). 프로젝트의 화면·기기 설정을 따른다. ip를 주면 프록시가 그 IP를 접속 IP로 앱에 전한다(x-e2e-client-ip, ADR 0016). */
export function newGuestContext(browser: Browser, baseURL: string, testInfo: TestInfo, ip?: string): Promise<BrowserContext> {
  return browser.newContext({ ...projectDevice(testInfo), baseURL, ignoreHTTPSErrors: true, ...(ip ? { extraHTTPHeaders: { "x-e2e-client-ip": ip } } : {}) });
}

/** 쪽지 한 장(번호로 찾는다) */
export const slipOf = (page: Page, number: number) => page.locator(`[data-testid="code-slip"][data-number="${number}"]`);
export const slipCodeOf = async (page: Page, number: number) => (await slipOf(page, number).getByTestId("slip-code").textContent())!.trim();
export const allSlipCodes = async (page: Page) => (await page.getByTestId("slip-code").allTextContents()).map((t) => t.trim());

export const CODE_PATTERN = /^[A-HJKMNP-Z2-9]{8}$/;

/** 저장소(local·session)·쿠키·주소·본문 표에 코드가 하나도 없음을 확인한다(절대 규칙 5). */
export async function expectNoCodeLeak(page: Page, codes: string[]): Promise<void> {
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, cookie: document.cookie }));
  const idb = await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    return dbs.map((d) => d.name);
  });
  const cookies = JSON.stringify(await page.context().cookies());
  const tableText = (await page.locator("table").allTextContents()).join(" ");
  for (const code of codes) {
    expect(stored).not.toContain(code);
    expect(cookies).not.toContain(code);
    expect(page.url()).not.toContain(code);
    expect(tableText).not.toContain(code);
  }
  expect(idb).toEqual([]);
}

/**
 * 프록시를 거쳐 앱에 JSON POST를 보낸다. x-e2e-client-ip로 접속 IP를 정하고(프록시가 X-Forwarded-For로 바꾼다), 쿠키는 보내지 않는다.
 * 기기 키(did) 쿠키가 없는 "처음 쓰는 기기"처럼 요청한다.
 */
const agent = new Agent({ keepAlive: true, rejectUnauthorized: false, maxSockets: 16 });
export function postFromIp(baseURL: string, path: string, body: unknown, ip: string): Promise<{ status: number; retryAfter: string | null }> {
  const url = new URL(path, baseURL);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "POST",
        agent,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "x-e2e-client-ip": ip },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: (res.headers["retry-after"] as string | undefined) ?? null }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** 교사 띠의 탭 줄(ADR 0040). 강좌 밖에서는 강좌·라이브러리 등이, 강좌 안에서는 명단·자료 등이 놓인다. */
export const mainNav = (page: Page) => page.getByRole("navigation", { name: "주 메뉴" });

/** 강좌 안에서 강좌 밖 메뉴는 「관리」에 있다. 열고 그 항목을 누른다. */
export async function openFromManageMenu(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "관리", exact: true }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}
