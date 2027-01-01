import { expect, test } from "@playwright/test";

// 이슈 334: 첫 화면(/)의 로그인 링크를 담은 카드는 화면 가운데에 있고, 두 링크는 같은 폭으로 세로로 쌓인다.
// 프로젝트 뷰포트(iPad 가로·크롬북)에 더해 세로와 좁은 폭도 잰다.
const EXTRA_VIEWPORTS = [
  { width: 768, height: 1024 },
  { width: 375, height: 812 },
];
const TOLERANCE_PX = 2;

test("/: 로그인 카드가 화면 가운데에 있고 두 링크는 같은 폭으로 쌓인다", async ({ page }) => {
  await page.goto("/");
  const card = page.locator("main > div");
  const student = page.getByRole("link", { name: "학생 로그인" });
  const teacher = page.getByRole("link", { name: "교사 로그인" });

  for (const viewport of [page.viewportSize()!, ...EXTRA_VIEWPORTS]) {
    await page.setViewportSize(viewport);
    const at = `${viewport.width}x${viewport.height}`;
    const [c, a, b] = await Promise.all([card, student, teacher].map(async (l) => (await l.boundingBox())!));

    expect.soft(Math.abs(c.x + c.width / 2 - viewport.width / 2), `${at} 카드 가로 중심`).toBeLessThanOrEqual(TOLERANCE_PX);
    expect.soft(Math.abs(c.y + c.height / 2 - viewport.height / 2), `${at} 카드 세로 중심`).toBeLessThanOrEqual(TOLERANCE_PX);
    expect.soft(Math.abs(a.x + a.width / 2 - viewport.width / 2), `${at} 링크 가로 중심`).toBeLessThanOrEqual(TOLERANCE_PX);
    expect.soft(b.x, `${at} 두 링크 왼쪽`).toBe(a.x);
    expect.soft(b.width, `${at} 두 링크 폭`).toBe(a.width);
    expect.soft(b.y, `${at} 교사 링크는 학생 링크 아래`).toBeGreaterThanOrEqual(a.y + a.height);
    expect.soft(a.height, `${at} 학생 링크 높이`).toBeGreaterThanOrEqual(44);
    expect.soft(b.height, `${at} 교사 링크 높이`).toBeGreaterThanOrEqual(44);
    expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${at} 가로 스크롤`).toBeLessThanOrEqual(0);
  }
});
