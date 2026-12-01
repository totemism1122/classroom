import { expect, test, type Page } from "@playwright/test";
import { ASSESSMENT_TITLE, PORTFOLIO_TITLE, expectSaved, loginStudent, openGrid, pendingDump, pendingKeys, readEntry, saveState, seedSheetCourse } from "./support/sheets";

// 이슈 108: 학생 그리드 화면(유형별 입력기·자동 저장·오프라인 보관·409 병합·제출). iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
// 로그인(Argon2id)이 시험마다 있어 부하가 큰 PC에서는 기본 30초가 빠듯하다.

test.describe.configure({ timeout: 120_000 });

const sidebar = (page: Page) => page.locator("#app-sidebar");
const cell = (page: Page, row: number, label: string) => page.getByLabel(`${row}번째 행 ${label}`, { exact: true });

/** window.confirm·alert는 모두 받아들이고 문구를 모은다. */
function acceptDialogs(page: Page): string[] {
  const messages: string[] = [];
  page.on("dialog", (dialog) => {
    messages.push(dialog.message());
    void dialog.accept();
  });
  return messages;
}

test("진입점: 강좌 홈과 사이드바에서 목록·그리드로 가고, 그리드에서는 사이드바가 접히며 떠나면 돌아온다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByText("준비 중입니다")).toHaveCount(0);
  await expect(sidebar(page)).toHaveCSS("width", "240px");

  await sidebar(page).getByRole("link", { name: "수행평가" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}/assessment`);
  await expect(page.getByRole("heading", { name: "수행평가" })).toBeVisible();
  await expect(page.getByTestId("sheet-item")).toHaveCount(1);
  await expect(page.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE);
  await expect(page.getByTestId("sheet-item")).toContainText("시작 전");
  await expect(sidebar(page).getByRole("link", { name: "수행평가" })).toHaveAttribute("aria-current", "page");

  await page.getByTestId("sheet-item").click();
  await page.waitForURL(`**/assessment/${seed.assessmentId}`);
  await expect(page.getByRole("heading", { name: ASSESSMENT_TITLE })).toBeVisible();
  await expect(sidebar(page)).toHaveCSS("width", "64px"); // 그리드 진입 시 자동 접기
  expect(await page.evaluate(() => localStorage.getItem("classroom.sidebar"))).toBeNull(); // 사용자의 선택으로 저장하지 않는다
  await expect(sidebar(page).getByRole("link", { name: "수행평가" })).toHaveAttribute("aria-current", "page");

  await sidebar(page).getByRole("link", { name: "포트폴리오" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}/portfolio`);
  await expect(sidebar(page)).toHaveCSS("width", "240px");
  await expect(page.getByTestId("sheet-item")).toContainText(PORTFOLIO_TITLE);

  // 다른 강좌·미게시 템플릿의 주소는 열리지 않는다
  const bad = await page.goto(`/courses/${seed.courseId}/assessment/${seed.portfolioId}`);
  expect(bad?.status()).toBe(404);
});

test("유형별 입력기·터치 크기·교사 열 없음, 입력 → 자동 저장 → 새로고침 후 유지", async ({ page }, testInfo) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  const table = page.getByRole("table", { name: "표" });
  await expect(table.getByRole("columnheader")).toHaveText(["번호", "이름*", "소감", "점수", "날짜", "등급", "확인", "사진", "문항"]);
  await expect(page.getByText("교사 의견")).toHaveCount(0); // teacherOnly 열은 학생에게 없다(결정 L)
  await expect(table.getByRole("row")).toHaveCount(3); // 머리글 + 고정 2행
  await expect(page.getByText("사진은 곧 지원됩니다")).toHaveCount(2);
  await expect(page.getByText("문항 고르기는 곧 지원됩니다")).toHaveCount(2);

  // 터치 영역·행 높이 44px 이상(체크박스는 칸 전체가 눌리는 라벨의 높이)
  for (const target of [cell(page, 1, "이름"), cell(page, 1, "점수"), cell(page, 1, "날짜"), cell(page, 1, "등급"), cell(page, 1, "확인").locator("xpath=.."), page.getByRole("button", { name: /1번째 행 소감/ }), page.getByRole("button", { name: "제출" })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  expect((await table.locator("thead th").first().boundingBox())!.height).toBeGreaterThan(0);

  await cell(page, 1, "이름").fill("홍길동");
  await cell(page, 1, "점수").fill("85");
  await cell(page, 1, "날짜").fill("2026-03-05");
  await cell(page, 1, "등급").selectOption("중");
  await cell(page, 1, "확인").check();
  await cell(page, 2, "이름").fill("김철수");

  // 긴 글 확장 편집창
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("첫 줄\n둘째 줄");
  await expect(dialog).toContainText("8 / 10000자");
  await dialog.getByRole("button", { name: "완료" }).click();
  await expect(dialog).toHaveCount(0);

  // 범위 밖 숫자는 보내지 않고 이유를 보인다
  await cell(page, 2, "점수").fill("150");
  await expect(page.getByRole("alert").filter({ hasText: "100 이하" })).toBeVisible();
  await cell(page, 2, "점수").fill("");

  await expectSaved(page);
  await expect.poll(async () => (await readEntry(seed.assessmentId, student.id))?.status).toBe("draft");
  const saved = await readEntry(seed.assessmentId, student.id);
  expect(saved!.dataJson).toEqual({
    rows: [
      { id: "r1", cells: { name: "홍길동", memo: "첫 줄\n둘째 줄", score: 85, day: "2026-03-05", grade: "중", done: true } },
      { id: "r2", cells: { name: "김철수" } },
    ],
  });

  await page.screenshot({ path: testInfo.outputPath("grid.png") }); // 화면 확인용(시험 결과 폴더에 남는다)
  await page.reload();
  await expect(cell(page, 1, "이름")).toHaveValue("홍길동");
  await expect(cell(page, 1, "점수")).toHaveValue("85");
  await expect(cell(page, 1, "날짜")).toHaveValue("2026-03-05");
  await expect(cell(page, 1, "등급")).toHaveValue("중");
  await expect(cell(page, 1, "확인")).toBeChecked();
  await expect(cell(page, 2, "이름")).toHaveValue("김철수");
  await expect(page.getByRole("button", { name: /1번째 행 소감/ })).toContainText("첫 줄 둘째 줄");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved");
  expect(await pendingKeys(page)).toEqual([]); // 서버가 확인한 뒤에는 기기에 남기지 않는다
});

test("셀을 떠나면 2초를 기다리지 않고 바로 저장한다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("바로 저장");
  await cell(page, 1, "점수").focus(); // 이름 셀을 떠난다
  await expect.poll(async () => (await readEntry(seed.assessmentId, seed.students[0].id))?.version, { timeout: 1500 }).toBe(1);
});

test("오프라인: 입력은 기기에 보관되고, 연결이 돌아오면 저장되며 보관분이 지워진다", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  await context.setOffline(true);
  await cell(page, 1, "이름").fill("오프라인 작성");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await expect(saveState(page)).toContainText("오프라인");
  await expect.poll(() => pendingKeys(page)).toEqual([`${student.id}/${seed.assessmentId}`]);
  const dump = await pendingDump(page);
  expect(dump).toContain("오프라인 작성");
  expect(dump).not.toContain(student.code);
  expect(dump).not.toContain(student.name);

  await context.setOffline(false);
  await expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 45_000 }); // online 이벤트 또는 15초 재시도
  await expect.poll(() => pendingKeys(page)).toEqual([]);
  expect((await readEntry(seed.assessmentId, student.id))!.dataJson).toEqual({ rows: [{ id: "r1", cells: { name: "오프라인 작성" } }] });
  await page.reload();
  await expect(cell(page, 1, "이름")).toHaveValue("오프라인 작성");
});

test("오프라인에서 새로고침 대신 다시 방문해도 보관분이 서버 내용 위에 올라와 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);

  // 저장 요청이 실패하는 동안 쓴 내용은 보관된다
  const failing = (url: URL) => /\/api\/courses\/[^/]+\/entries\/[^/]+$/.test(url.pathname);
  await page.route(failing, (route) => (route.request().method() === "PATCH" ? route.abort("connectionrefused") : route.continue()));
  await cell(page, 2, "이름").fill("보관할 내용");
  await cell(page, 2, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await page.unroute(failing);

  // 다시 방문하면(화면을 떠났다 돌아옴) 보관분을 보낸다
  await page.getByRole("link", { name: "강좌 홈" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}`);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(cell(page, 2, "이름")).toHaveValue("보관할 내용");
  await expectSaved(page);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson)).toContain("보관할 내용");
  expect(await pendingKeys(page)).toEqual([]);
});

test("409 병합: 다른 곳에서 버전이 올라간 뒤 입력해도 오류 없이 내 변경이 그 위에 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("내 첫 입력");
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;

  // 다른 기기(같은 학생의 다른 요청)가 버전을 올린다
  const origin = new URL(page.url()).origin;
  const other = await page.request.patch(`/api/courses/${seed.courseId}/entries/${entry.id}`, {
    data: { cells: [{ rowId: "r2", key: "name", value: "다른 기기에서" }] },
    headers: { origin, "If-Match": `"${entry.version}"` },
  });
  expect(other.status(), await other.text()).toBe(200);

  await cell(page, 1, "점수").fill("77");
  await cell(page, 1, "등급").focus();
  await expectSaved(page);
  await expect(page.getByTestId("save-status")).not.toContainText("충돌");
  await expect.poll(async () => (await readEntry(seed.assessmentId, student.id))!.version).toBe(entry.version + 2);
  expect((await readEntry(seed.assessmentId, student.id))!.dataJson).toEqual({
    rows: [
      { id: "r1", cells: { name: "내 첫 입력", score: 77 } },
      { id: "r2", cells: { name: "다른 기기에서" } },
    ],
  });
  await page.reload();
  await expect(cell(page, 2, "이름")).toHaveValue("다른 기기에서");
  await expect(cell(page, 1, "점수")).toHaveValue("77");
});

test("409가 3번 연속이면 충돌 상태로 멈추고 내용은 기기에 남으며, 다시 시도하면 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;

  let conflicts = 0;
  const route = (url: URL) => /\/api\/courses\/[^/]+\/entries\/[^/]+$/.test(url.pathname);
  await page.route(route, async (r) => {
    if (r.request().method() !== "PATCH") return r.continue();
    conflicts++;
    const current = { id: entry.id, templateId: seed.assessmentId, version: entry.version + conflicts, status: "draft", data: { rows: [{ id: "r1", cells: { name: "처음" } }] }, teacher: {}, notes: [] };
    return r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "version_conflict", message: "다른 곳에서 바뀌었습니다." }, current }) });
  });
  await cell(page, 1, "점수").fill("50");
  await cell(page, 1, "등급").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "conflict", { timeout: 20_000 });
  expect(conflicts).toBe(3);
  await expect(page.getByTestId("save-status").locator("..")).toContainText("다른 곳에서 바뀌었습니다");
  expect(await pendingKeys(page)).toEqual([`${student.id}/${seed.assessmentId}`]);

  await page.unroute(route);
  await page.getByRole("button", { name: "다시 시도" }).click();
  await expectSaved(page);
  expect((await readEntry(seed.assessmentId, student.id))!.dataJson).toMatchObject({ rows: [{ id: "r1", cells: { name: "처음", score: 50 } }] });
});

test("제출: 필수가 빠지면 그 칸이 강조되고, 채우면 제출되어 읽기 전용이 된다(새로고침 뒤에도)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const dialogs = acceptDialogs(page);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  // 저장한 적 없으면 제출할 내용이 없다
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("submit-message")).toContainText("입력한 내용이 없어");

  await cell(page, 1, "이름").fill("홍길동"); // 2번째 행의 필수 "이름"이 비어 있다
  await page.getByRole("button", { name: "제출" }).click(); // 저장되지 않은 변경을 먼저 저장한 뒤 제출한다
  await expect(page.getByTestId("submit-message")).toContainText("2번째 행");
  expect(dialogs.some((m) => m.includes("제출할까요"))).toBe(true);
  await expect(cell(page, 2, "이름")).toHaveAttribute("aria-invalid", "true");
  await expect(cell(page, 1, "이름")).not.toHaveAttribute("aria-invalid", "true");
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("draft");

  await cell(page, 2, "이름").fill("김철수");
  await expect(cell(page, 2, "이름")).not.toHaveAttribute("aria-invalid", "true"); // 고치면 강조가 사라진다
  await page.getByRole("button", { name: "제출" }).click();
  await expect(page.getByTestId("sheet-locked")).toContainText("제출했습니다");
  await expect(saveState(page)).toHaveAttribute("data-state", "locked");
  await expect(cell(page, 1, "이름")).toBeDisabled();
  await expect(cell(page, 1, "확인")).toBeDisabled();
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("submitted");

  await page.reload();
  await expect(page.getByTestId("sheet-locked")).toContainText("제출했습니다");
  await expect(cell(page, 1, "이름")).toBeDisabled();
  await expect(cell(page, 1, "이름")).toHaveValue("홍길동");

  await page.goto(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("sheet-item")).toContainText("제출함");
});

test("포트폴리오: 제출 버튼이 없고 행을 더하고 지울 수 있으며 새로고침해도 유지된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const dialogs = acceptDialogs(page);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "portfolio", seed.portfolioId);

  await expect(page.getByRole("button", { name: "제출" })).toHaveCount(0);
  await expect(page.getByText("아직 행이 없습니다")).toBeVisible();
  await expect(page.getByText("행은 500개까지 쓸 수 있습니다. (지금 0개)")).toBeVisible();
  expect((await page.getByRole("button", { name: "행 추가" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await page.getByRole("button", { name: "행 추가" }).click();
  await page.getByRole("button", { name: "행 추가" }).click();
  await cell(page, 1, "책 제목").fill("어린 왕자");
  await cell(page, 2, "책 제목").fill("데미안");
  await cell(page, 2, "읽은 날").fill("2026-04-01");
  await expectSaved(page);
  expect(((await readEntry(seed.portfolioId, student.id))!.dataJson as { rows: unknown[] }).rows).toHaveLength(2);

  await page.reload();
  await expect(cell(page, 1, "책 제목")).toHaveValue("어린 왕자");
  await expect(cell(page, 2, "읽은 날")).toHaveValue("2026-04-01");

  await page.getByRole("button", { name: "1번째 행 삭제" }).click(); // 내용이 있는 행은 먼저 묻는다
  expect(dialogs.some((m) => m.includes("행을 삭제할까요"))).toBe(true);
  await expectSaved(page);
  await page.reload();
  await expect(page.getByRole("table", { name: "표" }).getByRole("row")).toHaveCount(2); // 머리글 + 1행
  await expect(cell(page, 1, "책 제목")).toHaveValue("데미안");
});

test("같은 기기에서 학생을 바꿔 로그인해도 보관분이 섞이지 않고, 로그아웃 때 못 보낸 것은 경고 뒤 남았다가 같은 학생이 다시 들어오면 전송된다", async ({ page }) => {
  const seed = await seedSheetCourse(2);
  const [a, b] = seed.students;
  const dialogs = acceptDialogs(page);

  // A: 저장 요청이 실패하는 동안 쓴다 → 보관 → 로그아웃(마지막 전송 실패 → 경고 → 보관분을 남기고 나간다)
  const blockWrites = (url: URL) => /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/.test(url.pathname);
  await loginStudent(page, a.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(blockWrites, (route) => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "unavailable", message: "점검 중" } }) })));
  await cell(page, 1, "이름").fill("A의 보관 내용");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");
  expect(dialogs.some((m) => m.includes("이 기기에 보관"))).toBe(true);
  expect(await pendingKeys(page)).toEqual([`${a.id}/${seed.assessmentId}`]);
  const dump = await pendingDump(page);
  for (const secret of [a.code, a.name, b.code, b.name]) expect(dump).not.toContain(secret);
  expect(await readEntry(seed.assessmentId, a.id)).toBeNull();
  await page.unroute(blockWrites);

  // B: 같은 기기·같은 컨텍스트로 로그인. A의 내용은 보이지 않고 B의 입력은 B의 것으로만 저장된다.
  await loginStudent(page, b.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(cell(page, 1, "이름")).toHaveValue("");
  await cell(page, 1, "이름").fill("B의 내용");
  await expectSaved(page);
  expect((await pendingKeys(page)).sort()).toEqual([`${a.id}/${seed.assessmentId}`]); // A의 보관분은 B가 건드리지 않는다
  expect(await readEntry(seed.assessmentId, a.id)).toBeNull();
  await page.getByRole("button", { name: "로그아웃" }).click(); // 보관분이 없으니 경고 없이 나간다
  await page.waitForURL("**/login");

  // A: 다시 로그인하면 보관분이 전송된다
  await loginStudent(page, a.code, seed.courseId);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, a.id))?.dataJson ?? null), { timeout: 30_000 }).toContain("A의 보관 내용");
  await expect.poll(() => pendingKeys(page)).toEqual([]);
  expect(JSON.stringify((await readEntry(seed.assessmentId, b.id))!.dataJson)).toContain("B의 내용");
  expect(JSON.stringify((await readEntry(seed.assessmentId, b.id))!.dataJson)).not.toContain("A의 보관 내용");
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(cell(page, 1, "이름")).toHaveValue("A의 보관 내용");
});
