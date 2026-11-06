import { expect, test, type Page } from "@playwright/test";
import { loginAsTeacher } from "./support/admin";
import { createTeacherAccount } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";

// owner의 교사 관리 화면 E2E (이슈 #9, ADR 0014·0016): 초대(임시 비밀번호 1회 표시·복사), 재발급, 비활성화, teacher 역할의 403 화면.

test.describe.configure({ timeout: 150_000 });

const sidebarLink = (page: Page, name: string) => page.locator("#app-sidebar").getByRole("link", { name, exact: true });

async function firstLoginStep(page: Page, email: string, password: string) {
  await page.goto("/admin/login");
  await page.getByLabel("이메일").fill(email);
  await page.getByLabel("비밀번호").fill(password);
  await page.getByRole("button", { name: "로그인" }).click();
}

test("owner 초대 흐름: 임시 비밀번호는 한 번만 보이고 복사되며, 새로고침하면 사라지고, 재발급·비활성화는 확인 대화상자를 거친다", async ({ page, browser, baseURL }) => {
  const owner = await createTeacherAccount("active", "owner");
  // 클립보드는 브라우저마다 권한이 달라 복사 호출만 가로챈다
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void ((window as unknown as { __copied: string }).__copied = text) },
    });
  });
  page.on("dialog", (dialog) => void dialog.accept());
  await loginAsTeacher(page, owner);
  await sidebarLink(page, "교사 계정").click();
  await page.waitForURL(/\/admin\/teachers$/);
  await expect(page.getByRole("heading", { name: "교사 계정", level: 1 })).toBeVisible();
  await expect(sidebarLink(page, "교사 계정")).toHaveAttribute("aria-current", "page");
  // 내 계정 행에는 재발급·비활성화 버튼이 없다
  const ownRow = page.getByRole("row", { name: new RegExp(owner.email) });
  await expect(ownRow).toContainText("내 계정");
  await expect(ownRow.getByRole("button")).toHaveCount(0);

  // 초대
  const invitee = `e2e-invitee-${crypto.randomUUID().slice(0, 8)}@example.test`;
  await page.getByLabel("이메일").fill(invitee);
  await page.getByRole("button", { name: "초대" }).click();
  const temp = page.getByTestId("temp-password");
  await expect(temp).toBeVisible();
  const firstPassword = ((await temp.textContent()) ?? "").trim();
  expect(firstPassword.length).toBeGreaterThanOrEqual(12);
  await expect(page.getByRole("row", { name: new RegExp(invitee) })).toContainText("첫 로그인 대기");
  await page.getByRole("button", { name: "복사" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("임시 비밀번호를 복사했습니다.");
  expect(await page.evaluate(() => (window as unknown as { __copied: string }).__copied)).toBe(firstPassword);
  // 같은 이메일은 다시 초대할 수 없다
  await page.getByLabel("이메일").fill(invitee);
  await page.getByRole("button", { name: "초대" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("이미 등록된");

  // 비밀번호는 저장소·주소에 남지 않는다
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(stored).not.toContain(firstPassword);
  expect(page.url()).not.toContain(firstPassword);

  // 초대받은 교사는 임시 비밀번호로 새 비밀번호 설정 화면에 들어간다
  const guest = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true });
  const guestPage = await guest.newPage();
  await firstLoginStep(guestPage, invitee, firstPassword);
  await expect(guestPage.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();
  await guest.close();

  // 새로고침하면 임시 비밀번호는 다시 볼 수 없다. 이탈 경고(beforeunload)가 걸려 있었다.
  await page.reload();
  await expect(page.getByTestId("temp-password")).toHaveCount(0);
  await expect(page.getByRole("row", { name: new RegExp(invitee) })).toBeVisible();
  expect(await page.content()).not.toContain(firstPassword);

  // 재발급: 취소하면 그대로, 확인하면 새 임시 비밀번호가 한 번 나오고 이전 것은 쓸 수 없다
  const inviteeRow = page.getByRole("row", { name: new RegExp(invitee) });
  await inviteeRow.getByRole("button", { name: /임시 비밀번호 재발급/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "임시 비밀번호를 다시 발급할까요?" })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(page.getByTestId("temp-password")).toHaveCount(0);
  await inviteeRow.getByRole("button", { name: /임시 비밀번호 재발급/ }).click();
  await dialog.getByRole("button", { name: "재발급" }).click();
  await expect(temp).toBeVisible();
  const secondPassword = ((await temp.textContent()) ?? "").trim();
  expect(secondPassword).not.toBe(firstPassword);
  const guest2 = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true });
  const guest2Page = await guest2.newPage();
  await firstLoginStep(guest2Page, invitee, firstPassword);
  await expect(guest2Page.locator("#login-error")).toHaveText("이메일 또는 비밀번호를 확인해 주세요.");
  await guest2Page.getByLabel("비밀번호").fill(secondPassword);
  await guest2Page.getByRole("button", { name: "로그인" }).click();
  await expect(guest2Page.getByRole("form", { name: "새 비밀번호 설정" })).toBeVisible();
  await guest2.close();

  // 비활성화
  await inviteeRow.getByRole("button", { name: /비활성화/ }).click();
  await dialog.getByRole("button", { name: "비활성화" }).click();
  await expect(inviteeRow).toContainText("비활성");
  await expect(inviteeRow.getByRole("button")).toHaveCount(0);
  const guest3 = await browser.newContext({ baseURL: baseURL!, ignoreHTTPSErrors: true });
  const guest3Page = await guest3.newPage();
  await firstLoginStep(guest3Page, invitee, secondPassword);
  await expect(guest3Page.locator("#login-error")).toHaveText("이메일 또는 비밀번호를 확인해 주세요.");
  await guest3.close();
});

test("teacher 역할에게는 교사 계정 메뉴가 없고, 주소로 직접 들어가면 로그인이 아닌 403 화면이 나온다", async ({ page }) => {
  const teacher = await createTeacherAccount("active", "teacher");
  await loginAsTeacher(page, teacher);
  await expect(page.locator("#app-sidebar").getByRole("link", { name: "강좌", exact: true })).toBeVisible();
  await expect(sidebarLink(page, "교사 계정")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "교사 계정" })).toHaveCount(0); // 관리자 홈의 바로가기도 없다

  const response = await page.goto("/admin/teachers");
  expect(response!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/admin/teachers");
  expect(await page.locator("body").innerText()).not.toContain("임시 비밀번호"); // 교사 계정 화면의 내용은 하나도 보이지 않는다

  // API도 owner 전용이다
  expect((await pageFetch(page, "/api/admin/teachers")).status).toBe(403);
  expect((await pageFetch(page, "/api/admin/teachers", { method: "POST", body: { email: "x@example.test" } })).status).toBe(403);
});
