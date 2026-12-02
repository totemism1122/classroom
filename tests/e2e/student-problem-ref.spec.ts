import { expect, test, type Page } from "@playwright/test";
import { changeProblem, problemViewDwell, expectSaved, loginStudent, openGrid, readEntry, seedProblems, seedSheetCourse } from "./support/sheets";

// 이슈 110: 표의 연습문제 칸(problem_ref) — 문항 고르기 창, 칸의 요약, 펼쳐 보기(워터마크·해설 공개 규칙), 새로고침 뒤 유지, 비공개·삭제 표시.
// iPad(1024×768)·크롬북(1366×768) 둘 다에서 돈다.
test.describe.configure({ timeout: 120_000 });

const pickButton = (page: Page, row = 1) => page.getByRole("button", { name: new RegExp(`^${row}번째 행 문항 \\(문항 고르기 창 열기\\)`) });
const expandButton = (page: Page, row = 1) => page.getByRole("button", { name: `${row}번째 행 문항 펼쳐 보기` });
const dialog = (page: Page) => page.getByTestId("problem-dialog");

async function setup(page: Page) {
  const seed = await seedSheetCourse();
  const problems = await seedProblems(seed.courseId);
  const [student] = seed.students;
  await loginStudent(page, student.code, seed.courseId);
  await openGrid(page, seed.courseId, "assessment", seed.assessmentId);
  return { seed, problems, student };
}

test("창에서 소단원·난이도로 찾아 고르면 칸에 요약이 보이고, 펼쳐 보기는 워터마크 아래 한 문항만 보이며 해설은 공개된 난이도에서만, 새로고침 뒤에도 유지된다", async ({ page, browserName }) => {
  const { seed, problems, student } = await setup(page);
  await expect(pickButton(page)).toContainText("문항 고르기");
  expect(await readEntry(seed.assessmentId, student.id)).toBeNull();

  // 창: 공개 문항만(비공개 문항은 목록에도 없다), DOM에는 현재 문항 하나
  await pickButton(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByLabel("소단원")).toHaveValue(problems.unitId);
  await expect(page.getByRole("tab", { name: /하 \(1\)/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("problem-body")).toHaveCount(1);
  await expect(page.getByTestId("problem-body")).toContainText("하 문항 본문");
  await expect(dialog(page)).not.toContainText("비공개 문항 본문");
  await expect(page.getByTestId("watermark")).toBeAttached();
  for (const target of [page.getByRole("button", { name: "이 문항 고르기" }), page.getByRole("tab", { name: /중 \(1\)/ })]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // 해설 공개는 난이도별: 하는 해설이 나오고(확인하면), 중은 정답만 나온다.
  await page.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page.getByTestId("problem-answer")).toContainText("하 정답");
  await expect(page.getByRole("heading", { name: "해설" })).toBeVisible();
  await page.getByRole("tab", { name: /중 \(1\)/ }).click();
  await expect(page.getByTestId("problem-body")).toContainText("중 문항 본문");
  await page.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page.getByTestId("problem-answer")).toContainText("중 정답");
  await expect(page.getByRole("heading", { name: "해설" })).toHaveCount(0);
  await expect(dialog(page)).not.toContainText("중 비공개 해설");

  // 고르면 창이 닫히고 칸에 서버가 만든 요약이 보인다(자동 저장)
  await page.getByRole("button", { name: "이 문항 고르기" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(pickButton(page)).toContainText("1-1 다항식 · 중 · 중 문항 본문");
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(entry.dataJson).toEqual({ rows: [{ id: "r1", cells: { ref: { id: problems.midId, summary: "1-1 다항식 · 중 · 중 문항 본문" } } }] });

  // 펼쳐 보기: 그 문항 하나만(소단원·탭·이전·다음 없음), 워터마크, 해설은 비공개 난이도라 없다
  const dwellBefore = await problemViewDwell(student.id, problems.midId);
  await expandButton(page).click();
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByTestId("problem-body")).toHaveCount(1);
  await expect(page.getByTestId("problem-body")).toContainText("중 문항 본문");
  await expect(page.getByLabel("소단원")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "이전" })).toHaveCount(0);
  await expect(page.getByTestId("problem-surface")).toBeVisible();
  await expect(page.getByTestId("watermark").locator("span").first()).toBeVisible();
  await expect(page.getByTestId("watermark")).toContainText(String(student.number));
  await page.getByRole("button", { name: "확인", exact: true }).click();
  await expect(page.getByTestId("problem-answer")).toContainText("중 정답");
  await expect(page.getByRole("heading", { name: "해설" })).toHaveCount(0);
  await page.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  if (browserName !== "webkit") await expect(expandButton(page)).toBeFocused(); // 연 곳으로 초점이 돌아온다(WebKit은 클릭한 버튼에 초점을 주지 않아 돌려줄 곳이 없다)

  // 열람 기록은 기존 규칙대로 남는다(창에서 본 것도 학생이 문항을 본 것이다. 1분 안의 열람은 한 행에 합쳐지므로 체류 시간 합이 늘었는지 본다)
  await expect.poll(() => problemViewDwell(student.id, problems.midId)).toBeGreaterThan(dwellBefore);

  // 새로고침 뒤에도 유지
  await page.reload();
  await expect(pickButton(page)).toContainText("1-1 다항식 · 중 · 중 문항 본문");
  await expandButton(page).click();
  await expect(page.getByTestId("problem-body")).toContainText("중 문항 본문");
});

test("저장된 문항이 비공개가 되면 '비공개 문항'(요약 숨김), 지워지면 '삭제된 문항'으로 보이고 다른 문항을 다시 고를 수 있으며, 다시 공개하면 요약이 돌아온다", async ({ page }) => {
  const { seed, problems, student } = await setup(page);
  await pickButton(page).click();
  await page.getByRole("button", { name: "이 문항 고르기" }).click(); // 하 첫 문항
  await expect(pickButton(page)).toContainText("1-1 다항식 · 하 · 하 문항 본문");
  await expectSaved(page);

  await changeProblem(problems.lowId, { published: false });
  await page.reload();
  await expect(pickButton(page)).toContainText("비공개 문항");
  await expect(pickButton(page)).not.toContainText("하 문항 본문");
  await expect(expandButton(page)).toHaveCount(0);
  const stored = (await readEntry(seed.assessmentId, student.id))!.dataJson as { rows: { cells: { ref: { id: string; summary: string } } }[] };
  expect(stored.rows[0].cells.ref).toEqual({ id: problems.lowId, summary: "1-1 다항식 · 하 · 하 문항 본문" }); // 값은 보존된다

  await changeProblem(problems.lowId, { published: true });
  await page.reload();
  await expect(pickButton(page)).toContainText("1-1 다항식 · 하 · 하 문항 본문");

  await changeProblem(problems.lowId, { remove: true });
  await page.reload();
  await expect(pickButton(page)).toContainText("삭제된 문항");
  await expect(expandButton(page)).toHaveCount(0);

  // 지워진 문항 칸에서도 다른 문항을 고를 수 있다
  await pickButton(page).click();
  await expect(page.getByTestId("problem-body")).toContainText("중 문항 본문"); // 하 난이도에는 남은 공개 문항이 없어 중 탭으로 열린다
  await page.getByRole("button", { name: "이 문항 고르기" }).click();
  await expect(pickButton(page)).toContainText("1-1 다항식 · 중 · 중 문항 본문");
  await expectSaved(page);
});

test("고르는 사이 비공개가 된 문항은 그 셀만 떼어 내 안내하고, 같은 묶음의 다른 칸 입력은 저장된다", async ({ page }) => {
  const { seed, problems, student } = await setup(page);
  // 이름(저장 전 대기 변경)을 쓴 채로 창을 열고, 창이 열린 동안 교사가 비공개로 바꾼 문항을 고르면 두 변경이 같은 묶음으로 간다.
  await page.getByLabel("1번째 행 이름", { exact: true }).fill("홍길동");
  await pickButton(page).click();
  await expect(page.getByTestId("problem-body")).toContainText("하 문항 본문");
  await changeProblem(problems.lowId, { published: false });
  await page.getByRole("button", { name: "이 문항 고르기" }).click();
  await expect(page.getByTestId("dropped-problems")).toContainText("1번째 행 문항");
  await expectSaved(page);
  const entry = (await readEntry(seed.assessmentId, student.id))!;
  expect(entry.dataJson).toEqual({ rows: [{ id: "r1", cells: { name: "홍길동" } }] });
  await expect(pickButton(page)).toContainText("문항 고르기");
});
