import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";

// 문항 편집기 화면 E2E (이슈 #52, ADR 0018). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 소단원 생성 → 수식과 그림이 있는 문항 입력 → 미리보기에 KaTeX 렌더 → 저장 → 목록 반영 → 다시 열기, 이탈 경고,
// KaTeX CSS·글꼴이 CSP(font-src 'self')에서 위반 없이 로드되는지(빌드 결과에 data: 글꼴이 없는지).

test.describe.configure({ timeout: 150_000 });

const YEAR = 2094;
const suffix = () => crypto.randomUUID().slice(0, 6);
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "fixtures", "files", name));

/** 터치 영역 44px 이상(디자인 토큰 touch) */
async function expectTouch(locator: Locator): Promise<void> {
  const box = (await locator.boundingBox())!;
  expect(box.height, await locator.innerText().catch(() => "")).toBeGreaterThanOrEqual(44);
}

/** 브라우저가 알리는 CSP 위반을 모은다(goto 전에 불러야 첫 스크립트보다 리스너가 먼저 붙는다). */
async function watchViolations(page: Page): Promise<string[]> {
  const found: string[] = [];
  await page.exposeFunction("__reportCspViolation", (detail: string) => found.push(`event: ${detail}`));
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __reportCspViolation(d: string): void }).__reportCspViolation(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (message) => {
    if (/content security policy/i.test(message.text())) found.push(`console: ${message.text()}`);
  });
  return found;
}

/** 클립보드에서 그림을 붙여넣는 것과 같은 paste 이벤트(clipboardData에 파일 하나)를 textarea에 보낸다. */
async function pasteImage(field: Locator, name: string, type: string, bytes: Buffer): Promise<void> {
  await field.evaluate(
    (el, { base64, name: fileName, type: mime }) => {
      const data = new DataTransfer();
      data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], fileName, { type: mime }));
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: data });
      (el as HTMLTextAreaElement).focus();
      el.dispatchEvent(event);
    },
    { base64: bytes.toString("base64"), name, type },
  );
}

const imageLoaded = (img: Locator) => img.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 0);
const BLOB_MARKDOWN = /!\[그림\]\(blob:[0-9a-f-]{36}\)/;

test("소단원 생성 → 수식·그림(업로드·붙여넣기) 문항 → 서버 미리보기 → 저장 → 목록 → 다시 열기 → 이탈 경고, CSP 위반 0", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const dialogs: string[] = [];
  let decline = false;
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void (decline ? dialog.dismiss() : dialog.accept());
  });
  const violations = await watchViolations(page);
  await loginAsTeacher(page, teacher);

  // 소단원 만들기
  await page.goto(`/admin/courses/${course.id}/units`);
  const section = `1-${suffix().slice(0, 3)}`;
  const title = `다항식${suffix()}`;
  const add = page.getByRole("region", { name: "소단원 추가" });
  await add.getByLabel("대단원").fill("1. 다항식");
  await add.getByLabel(/소단원 표기/).fill(section);
  await add.getByLabel("소단원 제목").fill(title);
  await expectTouch(add.getByRole("button", { name: "소단원 추가" }));
  await add.getByRole("button", { name: "소단원 추가" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("소단원을 추가했습니다.");
  await expect(page.getByRole("row", { name: new RegExp(title) })).toContainText("0개");

  // 소단원 화면: 난이도별 해설 공개, 일괄 등록 링크 자리
  await page.getByRole("link", { name: `${section} ${title} 열기` }).click();
  await page.waitForURL(/\/units\/[0-9a-f-]{36}$/);
  const unitUrl = page.url();
  await expect(page.getByRole("heading", { name: `${section} ${title}`, level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "xlsx로 일괄 등록" })).toHaveAttribute("href", /\/units\/[0-9a-f-]{36}\/import$/);

  // 문항 편집기: 본문에 수식, 그림은 업로드 버튼으로
  await page.getByRole("link", { name: "하 문항 추가" }).click();
  await page.waitForURL(/\/problems\/new\?difficulty=low$/);
  await expect(page.getByLabel("난이도")).toHaveValue("low");
  const body = page.getByLabel("문항 본문", { exact: true });
  const answer = page.getByLabel("정답", { exact: true });
  const solution = page.getByLabel("해설", { exact: true });
  await expectTouch(page.getByRole("button", { name: "그림 올리기 (문항 본문)" }));
  await expectTouch(page.getByRole("button", { name: "저장" }));
  await expect(page.getByRole("button", { name: "저장" })).toBeDisabled(); // 변경이 없으면 저장할 것이 없다
  await body.fill("$x^2+1=5$ 일 때 양수 $x$의 값을 구하시오.\n\n");
  await page.locator('input[aria-label="그림 파일 (문항 본문)"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: fixture("sample.png") });
  await expect(body).toHaveValue(BLOB_MARKDOWN);
  await answer.fill("$x=2$");
  await solution.fill("$$\nx^2=4\n$$\n\n이므로 양수인 $x=2$.\n\n");
  await pasteImage(solution, "image.png", "image/png", fixture("sample.png")); // 클립보드 그림 붙여넣기
  await expect(solution).toHaveValue(BLOB_MARKDOWN);

  // 미리보기는 서버가 렌더한 결과: 수식(KaTeX)과 아직 저장하지 않은 그림이 보인다
  const previewBody = page.getByTestId("preview-body");
  await expect(previewBody.locator(".katex")).not.toHaveCount(0);
  await expect(page.getByTestId("preview-answer").locator(".katex")).not.toHaveCount(0);
  await expect(page.getByTestId("preview-solution").locator(".katex-display")).toHaveCount(1);
  for (const id of ["preview-body", "preview-solution"]) {
    const img = page.getByTestId(id).locator("img");
    await expect(img).toHaveCount(1);
    await expect(img).toHaveAttribute("src", new RegExp(`^/api/admin/courses/${course.id}/problem-images\\?blob=[0-9a-f-]{36}$`));
    await expect.poll(() => imageLoaded(img)).toBe(true);
  }

  // KaTeX CSS의 글꼴은 파일 주소(.next/static/media)이고 data: 글꼴이 빌드 결과에 없으며, 글꼴이 실제로 로드된다
  const fontUrls = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
      const css = await (await fetch(link.href)).text();
      urls.push(...(css.match(/@font-face\{[^}]*\}/g) ?? []).flatMap((rule) => rule.match(/url\([^)]*\)/g) ?? []));
    }
    return urls;
  });
  expect(fontUrls.filter((url) => /KaTeX/.test(url)).length, "KaTeX @font-face").toBeGreaterThan(0);
  expect(fontUrls.filter((url) => /url\(["']?data:/.test(url)), "data: 글꼴").toEqual([]);
  expect(await page.evaluate(() => document.fonts.ready.then(() => [...document.fonts].filter((f) => f.family.startsWith("KaTeX") && f.status === "loaded").length))).toBeGreaterThan(0);

  // 저장 전 상태: 이탈 경고(새로고침·탭 닫기 = beforeunload, 앱 안 링크 = 확인창)
  await expect(page.getByText("저장하지 않은 변경이 있습니다.", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
  decline = true;
  const back = page.getByRole("link", { name: `${section} ${title}` });
  await expectTouch(back);
  await back.click();
  await expect.poll(() => dialogs.filter((d) => d === "confirm").length).toBe(1);
  await expect(page).toHaveURL(/\/problems\/new/);
  await page.locator("#app-sidebar").getByRole("link", { name: "강좌", exact: true }).click(); // 셸 메뉴도 같은 확인을 거친다
  await expect.poll(() => dialogs.filter((d) => d === "confirm").length).toBe(2);
  await expect(page).toHaveURL(/\/problems\/new/);
  decline = false;

  // 서버가 거부할 글은 미리보기도 같은 안내로 거부한다(저장과 같은 상한). 고치면 사라진다.
  await answer.fill("$\\def\\a{x}\\a$");
  await expect(page.getByTestId("preview-error")).toContainText("매크로");
  await answer.fill("$x=2$");
  await expect(page.getByTestId("preview-error")).toBeHidden();

  // 저장 → 소단원 화면의 목록에 반영된다
  dialogs.length = 0;
  await page.getByRole("button", { name: "저장" }).click();
  await page.waitForURL(unitUrl);
  expect(dialogs).not.toContain("confirm"); // 저장한 뒤에는 떠나도 묻지 않는다
  await expect(page.getByRole("heading", { name: "하 문항 1개" })).toBeVisible();
  const row = page.getByTestId("problem-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("[그림]");
  await expect(row.getByRole("switch", { name: "하 1번 공개" })).toHaveAttribute("aria-checked", "false"); // 새 문항은 비공개로 시작

  // 다시 열면 그대로: 원문·수식·그림이 보인다(저장된 그림은 문항의 교사용 그림 주소)
  await page.getByRole("link", { name: "하 1번 수정" }).click();
  await page.waitForURL(/\/problems\/[0-9a-f-]{36}$/);
  await expect(page.getByLabel("문항 본문", { exact: true })).toHaveValue(/\$x\^2\+1=5\$ 일 때 양수 \$x\$의 값을 구하시오\./);
  await expect(page.getByLabel("문항 본문", { exact: true })).toHaveValue(BLOB_MARKDOWN);
  await expect(page.getByLabel("정답", { exact: true })).toHaveValue("$x=2$");
  await expect(page.getByTestId("preview-body").locator(".katex")).not.toHaveCount(0);
  const reopened = page.getByTestId("preview-body").locator("img");
  await expect(reopened).toHaveAttribute("src", /^\/api\/admin\/problems\/[0-9a-f-]{36}\/images\/[0-9a-f-]{36}$/);
  await expect.poll(() => imageLoaded(reopened)).toBe(true);
  await expect(page.getByTestId("preview-solution").locator("img")).toHaveCount(1);

  // 고쳐서 저장: 난이도를 중으로 바꾸고 공개한다. 저장 뒤에는 변경 표시가 사라지고 목록으로 돌아가도 묻지 않는다.
  await page.getByLabel("난이도").selectOption("mid");
  await page.getByLabel("학생에게 공개").check();
  await page.getByLabel("정답", { exact: true }).fill("$x=2$ (양수)");
  await expect(page.getByTestId("preview-answer")).toContainText("(양수)");
  await page.getByRole("button", { name: "저장" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("저장했습니다.");
  await expect(page.getByRole("heading", { name: "중 문항 수정", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "저장" })).toBeDisabled();
  dialogs.length = 0;
  await page.getByRole("link", { name: `${section} ${title}` }).click();
  await page.waitForURL(unitUrl);
  expect(dialogs).not.toContain("confirm");
  await expect(page.getByRole("heading", { name: "중 문항 1개" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "하 문항 0개" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "중 1번 공개" })).toHaveAttribute("aria-checked", "true");

  expect(violations, "브라우저가 보고한 CSP 위반").toEqual([]);
});

test("소단원 화면: 해설 공개 토글·문항 공개·순서 이동·삭제와 소단원 이름 이탈 경고, 소단원 순서", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let unitId: string;
  try {
    const first = await db.unit.create({ data: { courseId: course.id, chapter: "2. 방정식", section: "2-1", title: "일차방정식", sort: 1 } });
    await db.unit.create({ data: { courseId: course.id, chapter: "2. 방정식", section: "2-2", title: "이차방정식", sort: 2 } });
    unitId = first.id;
    await db.problem.createMany({
      data: [
        { unitId, difficulty: "low", bodyMd: "첫째 문항", sort: 1 },
        { unitId, difficulty: "low", bodyMd: "둘째 문항", sort: 2 },
        { unitId, difficulty: "high", bodyMd: "상 문항", sort: 1 },
      ],
    });
  } finally {
    await db.$disconnect();
  }
  const dialogs: string[] = [];
  let decline = false;
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void (decline ? dialog.dismiss() : dialog.accept());
  });
  await loginAsTeacher(page, teacher);

  // 소단원 순서: 둘째를 위로 → 새로고침해도 그대로
  await page.goto(`/admin/courses/${course.id}/units`);
  await expectTouch(page.getByRole("button", { name: "2-2 이차방정식 위로" }));
  await expect(page.getByRole("button", { name: "2-1 일차방정식 위로" })).toBeDisabled();
  await page.getByRole("button", { name: "2-2 이차방정식 위로" }).click();
  await expect(page.getByTestId("unit-row").first()).toContainText("이차방정식");
  await page.reload();
  await expect(page.getByTestId("unit-row").first()).toContainText("이차방정식");
  await expect(page.getByTestId("unit-row").nth(1)).toContainText("3개");

  // 소단원 화면
  await page.goto(`/admin/courses/${course.id}/units/${unitId}`);
  await expect(page.getByRole("heading", { name: "하 문항 2개" })).toBeVisible();

  // 난이도별 해설 공개: 중만 켠다. 새로고침해도 그대로, DB도 중만 true
  const mid = page.getByLabel("중 난이도 해설 공개");
  await expect(mid).not.toBeChecked();
  await mid.click(); // 서버가 바꾼 뒤에 켜지므로 check()의 즉시 확인을 쓰지 않는다
  await expect(mid).toBeChecked();
  await expect(page.getByTestId("panel-message")).toContainText("중 난이도 해설을 공개로 바꿨습니다.");
  await page.reload();
  await expect(page.getByLabel("중 난이도 해설 공개")).toBeChecked();
  await expect(page.getByLabel("하 난이도 해설 공개")).not.toBeChecked();
  await expect(page.getByLabel("상 난이도 해설 공개")).not.toBeChecked();
  await expectTouch(page.getByLabel("중 난이도 해설 공개").locator(".."));
  const checkDb = createTestDb();
  try {
    expect(await checkDb.unit.findUniqueOrThrow({ where: { id: unitId }, select: { solutionVisibleLow: true, solutionVisibleMid: true, solutionVisibleHigh: true } })).toEqual({
      solutionVisibleLow: false,
      solutionVisibleMid: true,
      solutionVisibleHigh: false,
    });
  } finally {
    await checkDb.$disconnect();
  }

  // 문항 공개 토글
  const firstSwitch = page.getByRole("switch", { name: "하 1번 공개" });
  await expectTouch(firstSwitch);
  await expect(firstSwitch).toHaveAttribute("aria-checked", "false");
  await firstSwitch.click();
  await expect(firstSwitch).toHaveAttribute("aria-checked", "true");
  await expect(firstSwitch).toHaveText("공개");

  // 문항 순서: 하 1번을 아래로 → 새로고침해도 그대로(공개 표시도 따라간다)
  await expectTouch(page.getByRole("button", { name: "하 1번 아래로" }));
  await page.getByRole("button", { name: "하 1번 아래로" }).click();
  const lowRows = page.locator('section[aria-labelledby="problems-low"]').getByTestId("problem-row"); // 제목의 개수가 바뀌어도 같은 묶음
  await expect(lowRows.first()).toContainText("둘째 문항");
  await page.reload();
  await expect(lowRows.first()).toContainText("둘째 문항");
  await expect(lowRows.nth(1)).toContainText("첫째 문항");
  await expect(lowRows.nth(1).getByRole("switch")).toHaveAttribute("aria-checked", "true");

  // 문항 삭제: 취소하면 그대로, 확인하면 지워진다
  await page.getByRole("button", { name: "하 1번 삭제" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "하 1번 문항을 지울까요?" })).toBeVisible();
  await dialog.getByRole("button", { name: "취소" }).click();
  await expect(lowRows).toHaveCount(2);
  await page.getByRole("button", { name: "하 1번 삭제" }).click();
  await dialog.getByRole("button", { name: "삭제" }).click();
  await expect(page.getByRole("heading", { name: "하 문항 1개" })).toBeVisible();
  await expect(lowRows).toHaveCount(1);
  await expect(lowRows.first()).toContainText("첫째 문항");

  // 소단원 이름 수정: 저장 전에는 이탈 경고, 저장하면 제목이 바뀐다
  const titleInput = page.getByLabel("소단원 제목");
  await titleInput.fill("일차방정식 (개정)");
  decline = true;
  await page.getByRole("link", { name: "소단원 목록" }).click();
  await expect.poll(() => dialogs.filter((d) => d === "confirm").length).toBe(1);
  await expect(page).toHaveURL(new RegExp(`/units/${unitId}$`));
  // 화면 안의 다른 링크(문항 수정·문항 추가·일괄 등록)도 같은 확인을 거친다
  for (const [index, name] of ["하 1번 수정", "하 문항 추가", "xlsx로 일괄 등록"].entries()) {
    await page.getByRole("link", { name }).click();
    await expect.poll(() => dialogs.filter((d) => d === "confirm").length, name).toBe(index + 2);
    await expect(page).toHaveURL(new RegExp(`/units/${unitId}$`));
  }
  decline = false;
  await page.getByRole("button", { name: "저장" }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("소단원을 저장했습니다.");
  await expect(page.getByRole("heading", { name: "2-1 일차방정식 (개정)", level: 1 })).toBeVisible();

  // 문항이 남은 소단원은 지울 수 없다(서버 409 안내)
  await page.getByRole("button", { name: "소단원 삭제" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "삭제" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("문항이 남아 있는 소단원은 지울 수 없습니다");
});

test("미리보기는 한 번에 한 요청만 보낸다(single-flight): 느린 응답 중에 입력이 바뀌어도 겹치지 않고, 끝나면 최신 글로 한 번 더 보낸다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let unitId: string;
  try {
    unitId = (await db.unit.create({ data: { courseId: course.id, chapter: "c", section: "1", title: "t", sort: 1 } })).id;
  } finally {
    await db.$disconnect();
  }
  let inflight = 0;
  let maxInflight = 0;
  const bodies: string[] = [];
  let releasePreview!: () => void;
  const gate = new Promise<void>((resolve) => (releasePreview = resolve));
  await page.route("**/problems/preview", async (route) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    bodies.push(route.request().postDataJSON().bodyMd);
    await gate; // 서버가 느린 상황(고정 지연이 아니라 게이트: 부하가 큰 PC에서 아래 대기가 지연보다 길어져도 응답이 먼저 끝나지 않는다)
    const response = await route.fetch(); // 서버 응답까지 기다린 뒤 돌려준다(그때까지 진행 중)
    await route.fulfill({ response });
    inflight -= 1;
  });
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/units/${unitId}/problems/new`);
  const body = page.getByLabel("문항 본문", { exact: true });
  await body.fill("$a$");
  await expect.poll(() => bodies.length).toBe(1); // 첫 요청이 나가 응답을 기다리는 중
  await body.fill("$a+b$");
  await page.waitForTimeout(1_000); // 디바운스(400ms)보다 오래 기다려도 진행 중이라 새 요청은 없다
  expect(bodies).toEqual(["$a$"]);
  await body.fill("$a+b+c$");
  expect(bodies).toEqual(["$a$"]); // 아직 첫 응답을 기다리는 중이라 새 요청이 없다
  releasePreview();
  await expect(page.getByTestId("preview-body")).toContainText("a+b+c"); // 첫 응답 뒤 최신 글로 한 번만 다시 보낸 결과
  expect(bodies).toEqual(["$a$", "$a+b+c$"]);
  expect(maxInflight).toBe(1);
});

test("다른 교사의 소단원·문항 화면은 403 화면이고, 내 강좌의 없는 소단원·문항 id는 404 화면이다", async ({ page }) => {
  const owner = await createTeacherAccount("active");
  const other = await createTeacherAccount("active");
  const course = await createCourseFor(owner.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let unitId: string;
  let problemId: string;
  try {
    unitId = (await db.unit.create({ data: { courseId: course.id, chapter: "c", section: "1", title: "t", sort: 1 } })).id;
    problemId = (await db.problem.create({ data: { unitId, difficulty: "low", bodyMd: "본문" } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, other);
  for (const path of [`/units`, `/units/${unitId}`, `/units/${unitId}/problems/new`, `/units/${unitId}/problems/${problemId}`]) {
    await page.goto(`/admin/courses/${course.id}${path}`);
    await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" }), path).toBeVisible();
  }
});

test("그림을 올리는 사이 다른 칸으로 옮겨 쓰면, 올린 뒤에도 글은 그 칸에 남는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const unit = await createUnitFor(course.id);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/units/${unit.id}/problems/new?difficulty=low`);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/problem-images?name=*", async (route) => {
    await held;
    await route.continue();
  });
  const body = page.getByLabel("문항 본문", { exact: true });
  const answer = page.getByLabel("정답", { exact: true });
  await body.fill("본문 ");
  await page.locator('input[aria-label="그림 파일 (문항 본문)"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: fixture("sample.png") });
  await body.pressSequentially("이어 쓴 글 "); // 올리는 사이 본문을 더 쓴다: 그림은 지금 커서 자리에 들어가야 한다
  await answer.click();
  await answer.pressSequentially("앞 ");
  release();
  await expect(body).toHaveValue(/^본문 이어 쓴 글 !\[[^\]]*\]\(blob:[0-9a-f-]{36}\)$/);
  await page.keyboard.type("뒤");
  await expect(answer).toHaveValue("앞 뒤");
  await expect(body).not.toHaveValue(/뒤/);
});

test("그림을 올리고 그 칸에 머물러 있으면 커서는 넣은 그림 바로 뒤에 있다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const unit = await createUnitFor(course.id);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/units/${unit.id}/problems/new?difficulty=low`);
  const body = page.getByLabel("문항 본문", { exact: true });
  await body.fill("앞뒤");
  await body.press("ArrowLeft"); // "앞|뒤"
  await page.locator('input[aria-label="그림 파일 (문항 본문)"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: fixture("sample.png") });
  await expect(body).toHaveValue(BLOB_MARKDOWN);
  await expect(body).toBeFocused();
  await page.keyboard.type("!");
  await expect(body).toHaveValue(/^앞!\[[^\]]*\]\(blob:[0-9a-f-]{36}\)!뒤$/);
});

/** 그림 올리기 응답을 `release()`까지 붙잡는다. */
async function holdUploads(page: Page): Promise<() => void> {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/problem-images?name=*", async (route) => {
    await gate;
    await route.continue();
  });
  return release;
}

async function openNewProblem(page: Page): Promise<void> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const unit = await createUnitFor(course.id);
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/units/${unit.id}/problems/new?difficulty=low`);
}

const IMAGE = "!\\[[^\\]]*\\]\\(blob:[0-9a-f-]{36}\\)";
const pickImage = (page: Page) => page.locator('input[aria-label="그림 파일 (문항 본문)"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: fixture("sample.png") });

test("그림 두 장을 겹쳐 올리고 다른 칸으로 옮겨도 두 장 다 커서 자리에 들어가고, 돌아와 이어 쓰면 그 뒤에 써진다", async ({ page }) => {
  await openNewProblem(page);
  const release = await holdUploads(page);
  const body = page.getByLabel("문항 본문", { exact: true });
  const answer = page.getByLabel("정답", { exact: true });
  await body.fill("앞뒤");
  await body.press("ArrowLeft"); // "앞|뒤"
  await pickImage(page);
  await pickImage(page);
  await answer.click();
  release();
  await expect(body).toHaveValue(new RegExp(`^앞${IMAGE}${IMAGE}뒤$`));
  await expect(answer).toBeFocused();
  await body.focus(); // Tab으로 돌아온 것처럼 커서 자리를 그대로 둔 채 초점만 준다
  await page.keyboard.type("!");
  await expect(body).toHaveValue(new RegExp(`^앞${IMAGE}${IMAGE}!뒤$`));
});

test("올리는 사이 본문 글을 선택해 두어도 글은 남고 그림은 선택 끝에 들어간다", async ({ page }) => {
  await openNewProblem(page);
  const release = await holdUploads(page);
  const body = page.getByLabel("문항 본문", { exact: true });
  await body.fill("앞뒤");
  await pickImage(page);
  await body.selectText();
  release();
  await expect(body).toHaveValue(new RegExp(`^앞뒤${IMAGE}$`));
});
