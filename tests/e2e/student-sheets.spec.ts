import { expect, test, type Page, type Request } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { ASSESSMENT_TITLE, PORTFOLIO_TITLE, closeTabToday, expectSaved, loginStudent, openGrid, pendingDump, pendingKeys, readEntry, saveState, seedSheetCourse, setTemplate, purgeDay } from "./support/sheets";
import { answerDuringNextInput } from "./support/held-answer";
import { traceInputs } from "./support/input-trace";

// 이슈 108: 학생 그리드 화면(유형별 입력기·자동 저장·오프라인 보관·409 병합·제출). iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
// 로그인(Argon2id)이 시험마다 있어 부하가 큰 PC에서는 기본 30초가 빠듯하다.

test.describe.configure({ timeout: 120_000 });

const menu = (page: Page) => page.getByRole("navigation", { name: "주 메뉴" });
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

test("진입점: 강좌 홈과 탭에서 목록·그리드로 간다", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await expect(page.getByText("준비 중입니다")).toHaveCount(0);

  await menu(page).getByRole("link", { name: "수행평가" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}/assessment`);
  await expect(page.getByRole("heading", { name: "수행평가" })).toBeVisible();
  await expect(page.getByTestId("sheet-item")).toHaveCount(1);
  await expect(page.getByTestId("sheet-item")).toContainText(ASSESSMENT_TITLE);
  await expect(page.getByTestId("sheet-item")).toContainText("시작 전");
  await expect(menu(page).getByRole("link", { name: "수행평가" })).toHaveAttribute("aria-current", "page");

  await page.getByTestId("sheet-item").click();
  await page.waitForURL(`**/assessment/${seed.assessmentId}`);
  await expect(page.getByRole("heading", { name: ASSESSMENT_TITLE })).toBeVisible();
  await expect(menu(page).getByRole("link", { name: "수행평가" })).toHaveAttribute("aria-current", "page");

  await menu(page).getByRole("link", { name: "포트폴리오" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}/portfolio`);
  await expect(page.getByTestId("sheet-item")).toContainText(PORTFOLIO_TITLE);

  // 주소의 mode가 템플릿과 다르거나(포트폴리오 템플릿을 assessment 주소로) 게시가 취소된 템플릿은 열리지 않는다
  const bad = await page.goto(`/courses/${seed.courseId}/assessment/${seed.portfolioId}`);
  expect(bad?.status()).toBe(404);
  await setTemplate(seed.assessmentId, { published: false });
  const unpublished = await page.goto(`/courses/${seed.courseId}/assessment/${seed.assessmentId}`);
  expect(unpublished?.status()).toBe(404);
});

test("유형별 입력기·터치 크기·교사 열 없음, 입력 → 자동 저장 → 새로고침 후 유지", async ({ page }, testInfo) => {
  await traceInputs(page, "[role=dialog] textarea"); // 이슈 241 진단(긴 글 창)
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);

  const table = page.getByRole("table", { name: "표" });
  await expect(table.getByRole("columnheader")).toHaveText(["번호", "이름*", "소감", "점수", "날짜", "등급", "확인", "사진", "문항"]);
  await expect(page.getByText("교사 의견")).toHaveCount(0); // teacherOnly 열은 학생에게 없다(결정 L)
  await expect(table.getByRole("row")).toHaveCount(3); // 머리글 + 고정 2행
  await expect(page.getByRole("button", { name: /행 사진 \(사진 창 열기\)/ })).toHaveCount(2);
  await expect(page.getByRole("button", { name: /행 문항 \(문항 고르기 창 열기\)/ })).toHaveCount(2);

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

test("긴 글 창: 서버 답이 오는 순간에 넣은 글자가 빠지지 않고 커서도 그 자리다(이슈 241)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  const box = page.getByRole("dialog").getByRole("textbox");
  await box.fill("가나");
  await box.press("ArrowLeft");
  await expectSaved(page);

  // 글자가 글 상자에 들어간 뒤 React가 알기 전에 시간표 답으로 화면이 다시 그려진다
  await answerDuringNextInput(page, `/api/courses/${seed.courseId}/access`);
  await page.keyboard.insertText("새");

  await expect(box).toHaveValue("가새나");
  expect(await box.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([2, 2]);
  await expect(page.getByRole("dialog")).toContainText("3 / 10000자");
  await expect.poll(async () => (await readEntry(seed.assessmentId, student.id))?.dataJson).toEqual({ rows: [{ id: "r1", cells: { memo: "가새나" } }] });
});

test("긴 글 창: 연 채로 다른 기기에서 바뀐 글은 창에 새로 보인다", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("가");
  await expectSaved(page);

  await context.setOffline(true);
  await cell(page, 1, "이름").fill("나");
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  const db = createTestDb();
  await db.sheetEntry.updateMany({ where: { templateId: seed.assessmentId, studentId: student.id }, data: { version: { increment: 1 }, dataJson: { rows: [{ id: "r1", cells: { name: "가", memo: "다른 기기에서 쓴 글" } }] } } });
  await db.$disconnect();
  await context.setOffline(false); // 밀린 저장이 충돌을 만나 서버의 새 내용 위에 다시 올린다

  await expect(page.getByRole("dialog").getByRole("textbox")).toHaveValue("다른 기기에서 쓴 글");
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
  // 쓴 뒤의 홈은 한 번 더 읽는다(ADR 0040 5절). 읽는 중에 주소로 옮기면 WebKit에서 Next가 그 읽기를 문서 이동으로 바꿔 끼어든다.
  // 그래서 이동의 RSC 응답과 그 뒤 새로 읽기의 응답이 모두 끝나기를 기다린다.
  const isHomeRead = (request: Request) => {
    const headers = request.headers();
    return new URL(request.url()).pathname === `/courses/${seed.courseId}` && headers.rsc === "1" && !headers["next-router-prefetch"] && !headers["next-router-segment-prefetch"];
  };
  let started = 0;
  let ended = 0;
  page.on("request", (request) => void (isHomeRead(request) && started++));
  page.on("requestfinished", (request) => void (isHomeRead(request) && ended++));
  page.on("requestfailed", (request) => void (isHomeRead(request) && ended++));
  await page.getByRole("link", { name: "강좌 홈" }).click();
  await page.waitForURL(`**/courses/${seed.courseId}`);
  await expect.poll(() => started >= 2 && started === ended).toBe(true);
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
    headers: { origin, "If-Match": `"${entry.version}"`, "x-student-id": student.id },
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
  await expect(page.getByTestId("save-status").locator("../..")).toContainText("다른 곳에서 바뀌었습니다");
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
  await expect(page.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
  await expect(saveState(page)).toHaveAttribute("data-state", "locked");
  await expect(cell(page, 1, "이름")).toBeDisabled();
  await expect(cell(page, 1, "확인")).toBeDisabled();
  await expect(page.getByRole("button", { name: "제출" })).toBeDisabled();
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("submitted");

  await page.reload();
  await expect(page.getByTestId("sheet-locked")).toContainText(/제출 완료 \d\d-\d\d \d\d:\d\d/);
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
  expect(await pendingKeys(page)).toEqual([`${a.id}/${seed.assessmentId}`]); // A의 보관분은 B가 건드리지 않는다
  expect(await readEntry(seed.assessmentId, a.id)).toBeNull();
  dialogs.length = 0;
  await page.getByRole("button", { name: "로그아웃" }).click(); // 보관분이 없으니 경고 없이 나간다
  await page.waitForURL("**/login");
  expect(dialogs).toEqual([]);

  // A: 다시 로그인하면 보관분이 전송된다
  await loginStudent(page, a.code, seed.courseId);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, a.id))?.dataJson ?? null), { timeout: 30_000 }).toContain("A의 보관 내용");
  await expect.poll(() => pendingKeys(page)).toEqual([]);
  expect(JSON.stringify((await readEntry(seed.assessmentId, b.id))!.dataJson)).toContain("B의 내용");
  expect(JSON.stringify((await readEntry(seed.assessmentId, b.id))!.dataJson)).not.toContain("A의 보관 내용");
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await expect(cell(page, 1, "이름")).toHaveValue("A의 보관 내용");
});

const blockWrites = (url: URL) => /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/.test(url.pathname);
const failWrites = (page: Page, status: number, code: string) =>
  page.route(blockWrites, (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: { code, message: "시험용 응답" } }) }),
  );

test("로그아웃 확인에서 취소하면 로그인이 유지되고 보관분도 그대로다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss(); // 취소
  });
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await failWrites(page, 503, "unavailable");
  await cell(page, 1, "이름").fill("보관할 내용");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await page.getByRole("button", { name: "로그아웃" }).click();
  await expect.poll(() => dialogs.length).toBeGreaterThan(0);
  expect(dialogs[0]).toContain("이 기기에 보관");
  await expect(page).toHaveURL(new RegExp(`/assessment/${seed.assessmentId}$`));
  await expect(page.getByRole("button", { name: "로그아웃" })).toBeEnabled();
  expect(await pendingKeys(page)).toEqual([`${student.id}/${seed.assessmentId}`]);
  const res = await page.request.get(`/api/courses/${seed.courseId}/entries/mine`, { headers: { "x-student-id": student.id } });
  expect(res.status()).toBe(200); // 세션은 그대로다
});

test("세션이 끝나(401) 저장하지 못해도 입력은 기기에 보관되고, 다시 로그인하면 전송된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  acceptDialogs(page);
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const route401 = (url: URL) => blockWrites(url);
  await page.route(route401, (route) =>
    route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "unauthorized", message: "로그인이 필요합니다." } }) }),
  );
  await cell(page, 1, "이름").fill("만료 중에 쓴 글");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await expect(page.getByTestId("save-status").locator("../..")).toContainText("로그인이 끝났습니다");
  expect(await pendingKeys(page)).toEqual([`${student.id}/${seed.assessmentId}`]);
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull();
  await page.unroute(route401);

  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.waitForURL("**/login");
  await loginStudent(page, student.code, seed.courseId);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson ?? null), { timeout: 30_000 }).toContain("만료 중에 쓴 글");
  await expect.poll(() => pendingKeys(page)).toEqual([]);
});

test("두 탭: 한 탭에서 A가 로그아웃하고 B가 로그인해도 A 탭의 보관분은 B 엔트리에 저장되지 않고, A가 다시 로그인하면 전송된다", async ({ context }) => {
  const seed = await seedSheetCourse(2);
  const [a, b] = seed.students;
  // 이 시험은 서버의 기대 학생 검사를 확인하므로 탭 새로고침(BroadcastChannel)을 끈다.
  await context.addInitScript(() => {
    Reflect.deleteProperty(window, "BroadcastChannel");
  });
  const tab1 = await context.newPage();
  await loginStudent(tab1, a.code, seed.courseId);
  await openGrid(tab1, seed.courseId, "assessment", seed.assessmentId);
  await failWrites(tab1, 503, "unavailable");
  await cell(tab1, 1, "이름").fill("A의 답");
  await cell(tab1, 1, "점수").focus();
  await expect(saveState(tab1)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
  await tab1.unroute(blockWrites);

  const tab2 = await context.newPage();
  acceptDialogs(tab2);
  await tab2.goto(`/courses/${seed.courseId}`);
  // tab2의 로그아웃 직전 전송도 실패하게 해(점검 중) A의 보관분이 그대로 남은 채 로그아웃한다
  await failWrites(tab2, 503, "unavailable");
  await tab2.getByRole("button", { name: "로그아웃" }).click(); // 다른 탭에서 A가 로그아웃하고
  await tab2.waitForURL("**/login");
  await tab2.unroute(blockWrites);
  await loginStudent(tab2, b.code, seed.courseId); // B가 로그인한다

  // A 탭의 재시도(15초)·수동 재시도가 B의 세션으로 나가면 B의 엔트리가 만들어진다. 서버가 막아야 한다.
  await tab1.getByRole("button", { name: "다시 시도" }).click();
  await expect(saveState(tab1)).toHaveAttribute("data-state", "session_changed", { timeout: 20_000 });
  await expect(tab1.getByTestId("sheet-locked")).toContainText("다른 학생으로 로그인되어 있습니다");
  await expect(cell(tab1, 1, "이름")).toBeDisabled();
  expect(await readEntry(seed.assessmentId, b.id)).toBeNull();
  expect(await readEntry(seed.assessmentId, a.id)).toBeNull();
  expect(await pendingKeys(tab1)).toEqual([`${a.id}/${seed.assessmentId}`]); // A의 보관분은 남아 있다

  // B 탭에서 로그아웃하고 A가 다시 로그인하면 보관분이 A의 엔트리로 간다
  await tab2.getByRole("button", { name: "로그아웃" }).click();
  await tab2.waitForURL("**/login");
  await loginStudent(tab2, a.code, seed.courseId);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, a.id))?.dataJson ?? null), { timeout: 30_000 }).toContain("A의 답");
  expect(await readEntry(seed.assessmentId, b.id)).toBeNull();
  await expect.poll(() => pendingKeys(tab2)).toEqual([]);
});

test("두 탭: 다른 탭에서 로그아웃하면 BroadcastChannel로 이 탭이 새로 고쳐져 로그인 화면이 되고, 쓴 내용은 남는다", async ({ context }) => {
  const seed = await seedSheetCourse();
  const [a] = seed.students;
  const tab1 = await context.newPage();
  await loginStudent(tab1, a.code, seed.courseId);
  await openGrid(tab1, seed.courseId, "assessment", seed.assessmentId);
  await cell(tab1, 1, "이름").fill("A의 내용");
  await expectSaved(tab1);
  const tab2 = await context.newPage();
  acceptDialogs(tab2);
  await tab2.goto(`/courses/${seed.courseId}`);
  await tab2.getByRole("button", { name: "로그아웃" }).click();
  await tab2.waitForURL("**/login");
  await tab1.waitForURL("**/login", { timeout: 20_000 }); // 옛 학생의 화면이 남지 않는다
  expect(JSON.stringify((await readEntry(seed.assessmentId, a.id))!.dataJson)).toContain("A의 내용");
});

test("뒤로 가기: 입력한 뒤 다른 메뉴로 갔다가 돌아와도 값이 유지된다(옛 화면 데이터를 쓰지 않는다)", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("뒤로 가도 남는 값");
  await expectSaved(page);
  await menu(page).getByRole("link", { name: "포트폴리오" }).click();
  await page.waitForURL("**/portfolio");
  await page.goBack();
  await page.waitForURL(`**/assessment/${seed.assessmentId}`);
  await expect(cell(page, 1, "이름")).toBeEnabled();
  await expect(cell(page, 1, "이름")).toHaveValue("뒤로 가도 남는 값");
  await expect(saveState(page)).toHaveAttribute("data-state", "saved");
});

test("템플릿이 바뀌어 맞지 않게 된 값은 떼어 내 보여 주고, 나머지는 계속 저장된다", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);

  // 교사가 "소감" 열을 없앴다(화면은 아직 모른다)
  await setTemplate(seed.assessmentId, { dropColumn: "memo" });
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("없어진 열에 쓴 글");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await cell(page, 1, "이름").fill("처음에서 고침");
  await cell(page, 1, "점수").focus();

  const dropped = page.getByTestId("dropped-values");
  await expect(dropped).toContainText("템플릿이 바뀌어 표에서 빠진 값");
  await expect(dropped.getByRole("textbox")).toHaveValue("없어진 열에 쓴 글");
  await expectSaved(page);
  await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson)).toContain("처음에서 고침");
  expect(JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson)).not.toContain("없어진 열에 쓴 글");
  await cell(page, 2, "이름").fill("계속 저장됨"); // 한 칸 때문에 저장이 멈추지 않는다
  await expectSaved(page);
  await expect(page.getByRole("button", { name: /1번째 행 소감/ })).toHaveCount(0); // 새 템플릿으로 바뀌었다
});

/** 이 기기에 남은 보관분 수(페이지 안에서 돈다). */
const storedPendingCount = () =>
  new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("classroom-sheets", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const count = open.result.transaction("pending").objectStore("pending").count();
      count.onsuccess = () => {
        open.result.close();
        resolve(count.result);
      };
    };
  });

test("긴 글 창을 연 채 그 열이 없어지면 창이 닫히고, 글 전문은 새로 고쳐도 닫을 때까지 남는다 (이슈 207)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);

  await setTemplate(seed.assessmentId, { dropColumn: "memo" });
  const long = "없어진 열에 쓴 긴 글입니다. ".repeat(10).trim();
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  await page.getByRole("dialog").getByRole("textbox").fill(long); // 창을 닫지 않는다

  await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 20_000 });
  const dropped = page.getByTestId("dropped-values");
  await expect(dropped.getByRole("textbox")).toHaveValue(long);
  await expect(dropped).toContainText(`서버에 저장되지 않았습니다. ${purgeDay()}부터 지워질 수 있습니다`);
  await expect(dropped).toBeFocused();
  await expectSaved(page);
  await page.reload();
  await expect(dropped.getByRole("textbox")).toHaveValue(long, { timeout: 20_000 });
  page.once("dialog", (dialog) => void dialog.accept());
  await dropped.getByRole("button", { name: "닫기" }).click();
  await expect(dropped).toHaveCount(0);
  // 기기에서 지우는 것은 화면보다 조금 늦다
  await expect.poll(() => page.evaluate(storedPendingCount)).toBe(0);
  await page.reload();
  await expect(page.getByTestId("save-status")).toBeVisible();
  await expect(dropped).toHaveCount(0);
});

/** 요청 하나를 붙잡는다: `arrived`는 요청이 온 때, `release()`를 부르면 서버로 보낸다. */
async function holdRequest(page: Page, url: string, method: string) {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    arrive();
    await released;
    await route.fallback();
  });
  return { arrived, release };
}

/** 이름을 저장한 뒤 교사가 "소감" 열을 없애고, 학생이 그 칸에 써서 저장 거부 → 템플릿 다시 읽기가 일어나게 한다. 거부될 PATCH와 다시 읽기를 붙잡아 둔다. */
async function startTemplateChange(page: Page) {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);
  await setTemplate(seed.assessmentId, { dropColumn: "memo" });
  const patch = await holdRequest(page, "**/api/courses/*/entries/*", "PATCH");
  const reload = await holdRequest(page, "**/api/courses/*/entries/mine", "GET");
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("없어진 열에 쓴 글");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await patch.arrived;
  const saved = async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson);
  return { patch, reload, saved };
}

test("템플릿을 다시 읽어 표를 다시 그려도 쓰던 칸은 그대로라, 그 앞뒤로 친 글자가 모두 저장된다 (이슈 205)", async ({ page }) => {
  const { patch, reload, saved } = await startTemplateChange(page);
  const name = cell(page, 1, "이름");
  await name.click(); // 아래에서는 칸을 다시 누르지 않는다: 초점이 빠지면 글자가 사라진다
  await name.press("End");
  const input = (await name.elementHandle())!;

  await page.keyboard.type("-응답대기");
  patch.release();
  await reload.arrived;
  await page.keyboard.type("-받는중");
  const typing = page.keyboard.type("-다시그리는중", { delay: 40 });
  reload.release();
  await typing;
  await expect(page.getByRole("button", { name: /1번째 행 소감/ })).toHaveCount(0); // 새 템플릿으로 다시 그렸다
  await expect(page.getByTestId("dropped-values").getByRole("textbox")).toHaveValue("없어진 열에 쓴 글");
  await page.keyboard.type("-직후");

  const typed = "처음-응답대기-받는중-다시그리는중-직후";
  expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
  await expect(name).toHaveValue(typed);
  await expectSaved(page);
  await expect.poll(saved).toContain(typed);
});

test("한글을 조합하는 중에 표를 다시 그려도 조합이 이어진다 (이슈 205)", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "조합 입력은 Chromium의 CDP로만 만들 수 있다. WebKit은 위 시험이 같은 입력창이 남는 것을 확인한다.");
  const { patch, reload, saved } = await startTemplateChange(page);
  const name = cell(page, 1, "이름");
  await name.click();
  await name.press("End");
  const ime = await context.newCDPSession(page);
  const compose = (text: string) => ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });

  await compose("ㅎ");
  patch.release();
  await reload.arrived;
  await compose("하");
  reload.release();
  await expect(page.getByRole("button", { name: /1번째 행 소감/ })).toHaveCount(0);
  await compose("한");
  await ime.send("Input.insertText", { text: "한" }); // 조합을 끝낸다

  await expect(name).toHaveValue("처음한");
  await expectSaved(page);
  await expect.poll(saved).toContain("처음한");
});

test("쓰는 중에 점수 범위가 좁아져 떼어 낸 값은, 칸에 남아 있는 동안 새 범위의 오류를 보이고 떠나면 되돌린다 (이슈 205)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  const score = cell(page, 1, "점수");
  await score.fill("3");
  await expectSaved(page);

  await setTemplate(seed.assessmentId, { columnRules: { key: "score", max: 5 } });
  await score.fill("9"); // 화면은 아직 옛 범위(0~100)다. 초점은 칸에 남는다
  await expect(page.getByTestId("dropped-values").getByRole("textbox")).toHaveValue("9");
  await expect(page.getByRole("alert").filter({ hasText: "5 이하여야 합니다." })).toBeVisible();
  await expect(score).toHaveAttribute("aria-invalid", "true");
  await expect(score).toBeFocused();
  await expect(score).toHaveValue("9");

  await score.blur();
  await expect(page.getByRole("alert").filter({ hasText: "이전 값으로 되돌렸습니다." })).toBeVisible();
  await expect(score).toHaveValue("3");
  expect((await readEntry(seed.assessmentId, student.id))!.dataJson).toEqual({ rows: [{ id: "r1", cells: { score: 3 } }] });
});

test("범위 밖이라 보내지 않은 점수는, 범위가 넓어져 표를 다시 그려도 저장되지 않았다고 보인다 (이슈 205)", async ({ page }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await cell(page, 1, "이름").fill("처음");
  await expectSaved(page);

  await setTemplate(seed.assessmentId, { dropColumn: "memo", columnRules: { key: "score", max: 200 } });
  const patch = await holdRequest(page, "**/api/courses/*/entries/*", "PATCH");
  await page.getByRole("button", { name: /1번째 행 소감/ }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("없어진 열에 쓴 글");
  await page.getByRole("dialog").getByRole("button", { name: "완료" }).click();
  await patch.arrived;
  const score = cell(page, 1, "점수");
  await score.fill("150"); // 옛 범위(0~100) 밖이라 보내지 않는다
  patch.release();
  await expect(page.getByRole("button", { name: /1번째 행 소감/ })).toHaveCount(0);

  await expect(score).toBeFocused();
  await expect(score).toHaveValue("150");
  await expect(page.getByRole("alert").filter({ hasText: "저장되지 않았습니다." })).toBeVisible();
  await score.blur();
  await expect(score).toHaveValue("");
});

test("수행평가가 시간 밖이면 목록·표 화면이 데이터 없이 안내만 보이고, 포트폴리오는 그대로 열린다 (ADR 0024 2절)", async ({ page }) => {
  const seed = await seedSheetCourse();
  await loginStudent(page, seed.students[0].code, seed.courseId);
  await closeTabToday(seed.courseId, "assessment");

  await page.goto(`/courses/${seed.courseId}/assessment`);
  await expect(page.getByTestId("closed-tab-notice")).toContainText("수행평가");
  await expect(page.getByTestId("sheet-item")).toHaveCount(0);
  await expect(page.getByText(ASSESSMENT_TITLE)).toHaveCount(0);

  await page.goto(`/courses/${seed.courseId}/assessment/${seed.assessmentId}`); // 주소를 직접 열어도 표를 읽지 않는다
  await expect(page.getByTestId("closed-tab-notice")).toBeVisible();
  await expect(page.getByRole("heading", { name: ASSESSMENT_TITLE })).toHaveCount(0);

  await page.goto(`/courses/${seed.courseId}/portfolio`); // 포트폴리오는 시간 밖에도 읽는다
  await expect(page.getByTestId("sheet-item")).toContainText(PORTFOLIO_TITLE);
});

// 이슈 237: 두 탭이 한 기기 보관소를 쓴다. 한 탭은 다른 탭이 보관한 글을 지우거나 덮어쓰지 않는다.
for (const other of ["다른 칸을 저장해도", "끊긴 채 더 써도"] as const)
  test(`한 탭이 끊긴 채 쓴 글은 다른 탭이 ${other} 남고, 그 탭을 닫으면 이어받아 저장한다`, async ({ page, context }) => {
    const seed = await seedSheetCourse();
    const [student] = seed.students;
    await loginStudent(page, student.code, seed.courseId);
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    const blockWrites = (url: URL) => /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/.test(url.pathname);
    const block = (tab: Page) => tab.route(blockWrites, (route) => route.abort("internetdisconnected"));
    await block(page);
    await cell(page, 1, "이름").fill("첫 탭의 글");
    await cell(page, 1, "점수").focus();
    await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });

    const second = await context.newPage();
    if (other === "끊긴 채 더 써도") await block(second);
    await openGrid(second, seed.courseId, "assessment", seed.assessmentId);
    await cell(second, 2, "이름").fill("둘째 탭의 글");
    await cell(second, 2, "점수").focus();
    await expect(saveState(second)).toHaveAttribute("data-state", other === "끊긴 채 더 써도" ? "offline" : "elsewhere", { timeout: 20_000 });
    await expect.poll(() => pendingDump(second)).toContain("첫 탭의 글");

    await page.close();
    await second.unroute(blockWrites);
    await second.reload();
    await expect(cell(second, 2, "이름")).toHaveValue("둘째 탭의 글", { timeout: 30_000 });
    await expect(cell(second, 1, "이름")).toHaveValue("첫 탭의 글", { timeout: 30_000 });
    await expectSaved(second);
    const data = JSON.stringify((await readEntry(seed.assessmentId, student.id))!.dataJson);
    expect(data).toContain("첫 탭의 글");
    expect(data).toContain("둘째 탭의 글");
    expect(await pendingKeys(second)).toEqual([]);
  });

test("다른 탭에 저장하지 않은 글이 있으면 제출 창에서 알리고 묻는다 (이슈 237)", async ({ page, context }) => {
  const seed = await seedSheetCourse();
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  await page.route(/\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/, (route) => route.abort("internetdisconnected"));
  await cell(page, 1, "이름").fill("끊긴 탭의 글");
  await cell(page, 1, "점수").focus();
  await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });

  const second = await context.newPage();
  await openGrid(second, seed.courseId, "assessment", seed.assessmentId);
  await cell(second, 1, "이름").fill("홍길동");
  await cell(second, 2, "이름").fill("김철수");
  await cell(second, 1, "점수").focus();
  await expect(saveState(second)).toHaveAttribute("data-state", "elsewhere", { timeout: 20_000 });

  let message = "";
  second.once("dialog", (dialog) => {
    message = dialog.message();
    void dialog.dismiss();
  });
  await second.getByRole("button", { name: "제출" }).click();
  await expect.poll(() => message).toContain("다른 탭에 저장하지 않은 글이 있습니다. 그대로 제출하면 그 글은 올라가지 않습니다. 제출할까요?");
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("draft");

  second.once("dialog", (dialog) => void dialog.accept());
  const held: (() => Promise<void>)[] = [];
  await second.route("**/submit", (route) => void held.push(() => route.continue()));
  await second.getByRole("button", { name: "제출" }).click();
  await expect(second.getByRole("button", { name: "제출하는 중…" })).toBeDisabled();
  await expect.poll(() => held.length).toBe(1);
  await held[0]();
  await expect(second.getByTestId("submit-message")).toContainText("제출했습니다");
  expect((await readEntry(seed.assessmentId, student.id))!.status).toBe("submitted");
});

// 이슈 207: 낡은 양식을 가진 탭이 다른 탭의 글을 이어받아도, 새 양식에서 멀쩡한 글은 떼지 않고 보낸다.
for (const { name, before, after, label, text, saved } of [
  { name: "더해진 열", before: {}, after: { addColumn: { key: "extra", label: "더한 열", type: "text" as const } }, label: "더한 열", text: "새 열에 쓴 글", saved: '"extra":"새 열에 쓴 글"' },
  { name: "넓어진 점수 범위", before: { columnRules: { key: "score", max: 5 } }, after: { columnRules: { key: "score", max: 100 } }, label: "점수", text: "50", saved: '"score":50' },
])
  test(`낡은 양식을 가진 탭이 이어받아도 ${name}의 글은 서버로 간다`, async ({ page, context }) => {
    const seed = await seedSheetCourse();
    const [student] = seed.students;
    await setTemplate(seed.assessmentId, before);
    await loginStudent(page, student.code, seed.courseId);
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    await setTemplate(seed.assessmentId, after);

    const second = await context.newPage();
    await second.route(/\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/, (route) => route.abort("internetdisconnected"));
    await openGrid(second, seed.courseId, "assessment", seed.assessmentId);
    await cell(second, 1, label).fill(text);
    await cell(second, 2, "이름").focus();
    await expect(saveState(second)).toHaveAttribute("data-state", "offline", { timeout: 20_000 });
    await expect.poll(() => pendingDump(second)).toContain(text);
    await second.close();

    await cell(page, 2, "이름").fill("첫 탭의 글");
    await cell(page, 1, "이름").focus();
    await expect.poll(async () => JSON.stringify((await readEntry(seed.assessmentId, student.id))?.dataJson), { timeout: 30_000 }).toContain(saved);
    await expectSaved(page);
    await expect(page.getByTestId("dropped-values")).toHaveCount(0);
    expect(await pendingKeys(page)).toEqual([]);
  });

// 이슈 248: 저장 상태가 바뀌어도 「제출」은 제자리에 있다. 누르는 사이 움직이면 첫 누름이 빗나간다.
for (const width of [null, 375]) {
  test(`저장 상태가 바뀌어도 제출 버튼은 움직이지 않고, 다시 보내는 동안에는 표도 제자리에 있다${width ? `(폭 ${width})` : ""}`, async ({ page }) => {
    if (width) await page.setViewportSize({ width, height: 700 });
    const seed = await seedSheetCourse();
    await loginStudent(page, seed.students[0].code, seed.courseId);
    await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
    const submit = page.getByRole("button", { name: "제출" });
    const where = async () => ({ submit: await submit.boundingBox(), cell: (await cell(page, 1, "이름").boundingBox())!.y });
    const saved = await where();

    // 저장 요청을 붙잡았다가 끊는다
    const writes = /\/api\/courses\/[^/]+\/(entries\/[^/]+|templates\/[^/]+\/entry)$/;
    const held: (() => Promise<void>)[] = [];
    await page.route(writes, (route) => void held.push(() => route.abort("internetdisconnected")));
    // 붙잡힌 요청을 모두 끊는다. 자동 재시도가 겹치면 여러 개일 수 있다.
    const cut = async () => {
      await expect(async () => {
        for (const abort of held.splice(0)) await abort();
        await expect(saveState(page)).toHaveAttribute("data-state", "offline", { timeout: 500 });
      }).toPass();
    };
    await cell(page, 1, "이름").fill("끊긴 글");
    await cell(page, 1, "점수").focus();
    await expect(saveState(page)).toHaveAttribute("data-state", "saving");
    expect((await where()).submit).toEqual(saved.submit);
    await cut();
    const offline = await where();
    expect(offline.submit).toEqual(saved.submit);
    // 좁은 화면에서도 안내는 세로로 늘어서지 않는다
    expect((await page.getByText("인터넷에 연결되지 않아").boundingBox())!.width).toBeGreaterThan(200);

    // 칸을 벗어나 다시 보내는 동안
    await cell(page, 1, "이름").fill("끊긴 글 더");
    await cell(page, 1, "점수").focus();
    await expect(saveState(page)).toHaveAttribute("data-state", "saving");
    expect(await where()).toEqual(offline);
    // 「저장 중…」은 「제출」 바로 옆에 있다(보이지 않는 「다시 시도」가 사이를 벌리지 않는다)
    const status = (await saveState(page).boundingBox())!;
    if (!width) expect((await submit.boundingBox())!.x - (status.x + status.width)).toBeLessThan(40);
    await expect(page.getByRole("button", { name: "다시 시도" })).toHaveCount(0); // 자리만 남는다
    await cut();
    expect(await where()).toEqual(offline);

    // 쓰다가 바로 누른 첫 누름이 닿는다
    await page.unroute(writes);
    await page.route(writes, (route) => route.abort("internetdisconnected"));
    await cell(page, 1, "이름").fill("끊긴 글 더 더");
    await submit.click();
    await expect(page.getByTestId("submit-message")).toContainText("저장하지 못한 내용이 있어");
  });
}
