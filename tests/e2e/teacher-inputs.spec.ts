import { expect, test, type Locator, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, createUnitFor, ensureSchoolYear } from "./support/fixtures";
import { answerDuringNextInput } from "./support/held-answer";
import { hydrated } from "./support/sheets";

// 이슈 241(교사 화면): 서버 답으로 화면이 다시 그려지는 순간에 친 글자가 빠지지 않는다. 값이 정말 바뀌면 입력란은 갱신된다.
// 답마다 다시 그리는 경로가 다르므로 화면(경로)마다 하나씩 본다.
test.describe.configure({ timeout: 150_000 });

const YEAR = 2076; // 다른 spec이 쓰는 학년도(2081은 읽기 전용)와 겹치지 않는 값
const uid = () => crypto.randomUUID().slice(0, 6);

async function seed(role: "teacher" | "owner" = "teacher") {
  const teacher = await createTeacherAccount("active", role);
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  return { teacher, course };
}

async function open(page: Page, path: string) {
  await page.goto(path);
  await hydrated(page);
}

/** `path`의 답을 쥐어 두고 `box` 끝에 한 글자를 친다. 답은 그 글자가 들어간 직후 화면에 전해진다. */
async function typeDuringAnswer(page: Page, box: Locator, char: string, path: string, act: () => Promise<unknown>, method = "GET") {
  await answerDuringNextInput(page, path, act, method);
  await box.focus();
  await box.press("End");
  const before = await box.inputValue();
  await page.keyboard.insertText(char);
  await expect(box).toHaveValue(before + char);
}

test("자료 편집기: 목록을 다시 읽는 답이 오는 순간에 친 글자가 남는다", async ({ page }) => {
  const { teacher, course } = await seed();
  const db = createTestDb();
  const link = (title: string, sort: number) => ({ kind: "video_link" as const, title, sort, externalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  await db.material.create({ data: { courseId: course.id, category: "video", title: "학습 영상", files: { create: [link("첫째", 1), link("둘째", 2)] } } });
  await db.$disconnect();
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/materials`);
  await page.getByRole("button", { name: "학습 영상 수정" }).click();
  const editor = page.getByRole("region", { name: "자료 수정" });
  const names = editor.getByTestId("attachment").getByRole("textbox");

  const boxes: [Locator, string][] = [
    [editor.getByLabel("제목"), "가"],
    [editor.getByLabel("본문 (마크다운)"), "나"],
    [editor.getByLabel(/링크 붙이기/), "a"],
    [names.nth(1), "다"],
  ];
  for (const [i, [box, char]] of boxes.entries()) {
    // 첫째 첨부의 이름을 저장하면 목록을 다시 읽는다. 서버가 다듬은 이름은 입력란에 보인다.
    await names.nth(0).fill(`  첫째 ${i}  `);
    await typeDuringAnswer(page, box, char, "/materials", () => editor.getByRole("button", { name: "이름 저장" }).first().click());
    await expect(names.nth(0)).toHaveValue(`첫째 ${i}`);
  }

  // 링크 칸의 Enter는 자료를 저장하지 않고 링크만 붙인 뒤 칸을 비운다
  const url = editor.getByLabel(/링크 붙이기/);
  await url.fill("https://youtu.be/dQw4w9WgXcQ");
  await url.press("Enter");
  await expect(editor.getByTestId("attachment")).toHaveCount(3);
  await expect(url).toHaveValue("");
});

test("문항 편집기: 미리보기 답이 오는 순간에 친 글자가 남는다", async ({ page }) => {
  const { teacher, course } = await seed();
  const unit = await createUnitFor(course.id);
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/units/${unit.id}/problems/new`);
  for (const label of ["문항 본문", "정답", "해설"]) {
    const box = page.getByRole("textbox", { name: label, exact: true });
    await typeDuringAnswer(page, box, "새", "/problems/preview", () => box.fill("가"), "POST");
  }
});

test("강좌 화면: 목록을 다시 읽는 답이 오는 순간에 친 글자가 남고, 만든 뒤 과목 칸은 비워진다", async ({ page }) => {
  const { teacher, course } = await seed("owner");
  await loginAsTeacher(page, teacher);
  await open(page, "/admin/courses");
  const create = page.getByRole("region", { name: "강좌 만들기" });
  const subject = create.getByLabel("과목");
  await create.getByLabel("학년도").selectOption({ label: `${YEAR}학년도` });
  await page.getByRole("button", { name: `${course.subject} 1학년 1반 수정` }).click();
  const edit = page.getByRole("form", { name: `${course.subject} 1학년 1반 수정` });

  const boxes: [Locator, string][] = [
    [subject, "새"],
    [create.getByLabel("학년", { exact: true }), "2"],
    [create.getByLabel("반"), "3"],
    [edit.getByLabel("과목"), "새"],
    [edit.getByLabel("학년", { exact: true }), "2"],
    [edit.getByLabel("반"), "3"],
    [page.getByRole("region", { name: /학년도 만들기/ }).getByLabel("학년도"), "2"],
  ];
  for (const [box, char] of boxes) {
    await subject.fill(`과목${uid()}`);
    await create.getByLabel("학년", { exact: true }).fill("1");
    await create.getByLabel("반").fill("1");
    await typeDuringAnswer(page, box, char, "/api/admin/courses", () => create.getByRole("button", { name: "강좌 만들기" }).click());
    await expect(page.getByTestId("panel-message")).toHaveText("강좌를 만들었습니다.");
    if (box !== subject) await expect(subject).toHaveValue("");
  }
});

test("휴업일: 목록을 다시 읽는 답이 오는 순간에 친 글자가 남고, 더한 뒤 이름 칸은 비워진다", async ({ page }) => {
  const { teacher } = await seed("owner");
  await loginAsTeacher(page, teacher);
  await open(page, "/admin/courses");
  const section = page.getByTestId(`closures-${YEAR}`);
  await section.getByRole("button", { name: "휴업일 관리" }).click();
  const form = section.getByRole("form", { name: `${YEAR}학년도 휴업일 더하기` });
  const title = form.getByLabel("이름");
  await title.fill(`방학${uid()}`);
  await form.getByLabel("시작일").fill(`${YEAR}-08-01`);
  await form.getByLabel("종료일").fill(`${YEAR}-08-02`);
  await typeDuringAnswer(page, title, "새", "/closures", () => form.getByRole("button", { name: "휴업일 더하기" }).click());
  await expect(form.getByLabel("시작일")).toHaveValue("");
});

test("템플릿 목록: 다른 줄의 저장 답이 오는 순간에 친 새 제목이 남고, 한글 조합도 이어진다", async ({ page, browserName }) => {
  const { teacher, course } = await seed();
  const db = createTestDb();
  await db.sheetTemplate.create({ data: { courseId: course.id, title: "있는 표", mode: "assessment", schemaJson: { version: 1, mode: "assessment", layout: "rows", rowMode: "fixed", rowCount: 1, columns: [{ key: "c1", label: "내용", type: "text" }] } } });
  await db.$disconnect();
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/templates`);
  await page.getByRole("button", { name: "새로 만들기" }).click();
  const title = page.getByLabel("새 템플릿 제목");
  await title.fill("가");
  const copy = page.getByRole("button", { name: "있는 표 복제", exact: true });
  await typeDuringAnswer(page, title, "새", "?archived=include", () => copy.click());

  if (browserName !== "chromium") return; // 조합 입력은 CDP로만 만들 수 있다
  const ime = await page.context().newCDPSession(page);
  const compose = (text: string) => ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await title.fill("");
  await answerDuringNextInput(page, "?archived=include", () => copy.click());
  await title.focus();
  for (const step of ["ㅎ", "하", "한"]) await compose(step);
  await ime.send("Input.insertText", { text: "한" });
  await expect(title).toHaveValue("한");
});

test("명단: 확정 뒤 명단을 다시 읽는 답이 오는 순간에 친 글자가 남고, 붙여넣기 칸은 비워진다", async ({ page }) => {
  const { teacher, course } = await seed();
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/students`);
  const paste = page.getByLabel("붙여넣기 (한 줄에 번호, 이름)");
  const count = page.getByLabel("인원 수", { exact: true });
  for (const [i, [box, char]] of ([[count, "1"], [paste, "9"]] as const).entries()) {
    await count.fill("2"); // 채워 두어야 커서가 끝에 있다
    await paste.fill(`${i + 1}, 학생`);
    await page.getByRole("button", { name: "미리보기" }).click();
    await typeDuringAnswer(page, box, char, "/students", () => page.getByRole("button", { name: "이 명단으로 확정" }).click());
    if (box === count) await expect(paste).toHaveValue("");
  }
});

test("교사 계정: 초대 뒤 목록을 다시 읽는 답이 오는 순간에 친 이메일이 남고, 보낸 이메일은 지워진다", async ({ page }) => {
  const { teacher } = await seed("owner");
  await loginAsTeacher(page, teacher);
  await open(page, "/admin/teachers");
  const email = page.getByLabel("이메일");
  await email.fill(`e2e-ui-${uid()}@example.test`);
  await typeDuringAnswer(page, email, "a", "/api/admin/teachers", () => page.getByRole("button", { name: "초대" }).click());
  await expect(email).toHaveValue("a");
});

test("AI 설정: 저장 답이 오는 순간에 친 지침이 남고, 서버가 다듬은 글은 칸에 보인다", async ({ page }) => {
  const { teacher, course } = await seed();
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/ai/settings`);
  const box = page.getByLabel("교사 추가 지침");
  const save = page.getByRole("button", { name: "저장", exact: true });
  await box.fill("가");
  await typeDuringAnswer(page, box, "새", "/ai/settings", () => save.click(), "PUT");
  await box.fill("  나  ");
  await save.click();
  await expect(box).toHaveValue("나");
});

/** 학생 한 명이 제출한 표. */
async function seedEntry(courseId: string, schemaJson: object) {
  await addStudentsTo(courseId, [1]);
  const db = createTestDb();
  const template = await db.sheetTemplate.create({ data: { courseId, title: "집계 표", mode: "assessment", schemaJson, published: true } });
  const student = await db.student.findFirstOrThrow({ where: { courseId } });
  const entry = await db.sheetEntry.create({ data: { templateId: template.id, studentId: student.id, status: "submitted", dataJson: { rows: [{ id: "r1", cells: { memo: "사과" } }] }, lastSavedAt: new Date(), submittedAt: new Date() } });
  await db.$disconnect();
  return { template, entry };
}

const aggregateSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 1,
  columns: [
    { key: "memo", label: "소감", type: "text" },
    { key: "opinion", label: "교사 의견", type: "text", teacherOnly: true },
    { key: "pt", label: "항목 점수", type: "number", teacherOnly: true },
  ],
};

test("집계 보기: 일괄 저장·내보내기 검사의 답이 오는 순간에 친 글자가 남는다", async ({ page }) => {
  const { teacher, course } = await seed();
  const { template, entry } = await seedEntry(course.id, aggregateSchema);
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/templates/${template.id}/entries/aggregate`);

  // 일괄 저장이 도는 동안 찾기 칸은 열려 있다
  await page.getByLabel("1번 총점").fill("3");
  await typeDuringAnswer(page, page.getByTestId("aggregate-search"), "1", `/entries/${entry.id}`, () => page.getByTestId("aggregate-save").click(), "PATCH");
  await page.getByTestId("aggregate-search").fill("");

  // 내보내기 사전 검사가 실패하면 안내가 떠 표가 다시 그려진다
  await page.route("**/export.xlsx*check=1", (route) => route.fulfill({ status: 409, json: { error: { code: "test", message: "내보낼 수 없습니다." } } }));
  for (const [label, char] of [["1번 1행 교사 의견", "새"], ["1번 1행 항목 점수", "7"], ["1번 총점", "1"]]) {
    await typeDuringAnswer(page, page.getByLabel(label, { exact: true }), char, "check=1", () => page.getByTestId("aggregate-export").click());
    await expect(page.getByTestId("panel-message")).toHaveText("내보낼 수 없습니다.");
  }
});

/** 학생 표 하나의 채점 화면을 연다. */
async function openGrading(page: Page) {
  const { teacher, course } = await seed();
  const { template, entry } = await seedEntry(course.id, aggregateSchema);
  await loginAsTeacher(page, teacher);
  await open(page, `/admin/courses/${course.id}/templates/${template.id}/entries/${entry.id}`);
  const dialog = page.getByTestId("note-dialog");
  return { entry, dialog, box: dialog.getByRole("textbox") };
}

const addNote = (page: Page) => page.getByRole("button", { name: "1번째 행 소감 메모 달기" });
const editNote = (page: Page) => page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" });

/** 메모 창을 열어 쓰고, 저장 답을 쥔 채로 돌아온다. `answer`는 답을 놓는다(status를 주면 그 오류로 답한다). */
async function saveNoteHeld(page: Page) {
  const { dialog, box } = await openGrading(page);
  await addNote(page).click();
  await box.fill("쓰던 메모");
  const answer = await holdNotes(page);
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await expect(box).toBeDisabled();
  return { dialog, box, answer };
}

/** 메모 쓰기 요청을 한 번 쥔다. */
async function holdNotes(page: Page) {
  let release!: (status?: number) => void;
  const held = new Promise<number | undefined>((resolve) => (release = resolve));
  await page.route(
    "**/entries/*/notes**",
    async (route) => {
      const status = await held;
      if (status) await route.fulfill({ status, json: { error: { code: "test", message: "저장하지 못했습니다." } } });
      else await route.continue();
    },
    { times: 1 },
  );
  return release;
}

// 닫는 길 셋. 막혀 있어야 하므로 눌러지기를 기다리지 않는다(force).
const CLOSE_WAYS: [string, (page: Page) => Promise<unknown>][] = [
  ["닫기 단추로", (page) => page.getByTestId("note-dialog").getByRole("button", { name: "닫기", exact: true }).click({ force: true })],
  ["배경 누름으로", (page) => page.getByRole("button", { name: "메모 창 닫기" }).click({ position: { x: 5, y: 600 }, force: true })],
  ["Esc로", (page) => page.keyboard.press("Escape")],
];

for (const [way, close] of CLOSE_WAYS) {
  test(`메모 창: 저장이 도는 동안에는 ${way} 닫히지 않고, 답이 오면 저장되고 닫힌다`, async ({ page }) => {
    const { dialog, box, answer } = await saveNoteHeld(page);
    await close(page);
    await expect(box).toHaveValue("쓰던 메모");
    answer();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" })).toBeVisible();
  });
}

test("메모 창: 저장 중에도 초점은 창 안에 있고, 실패하면 쓴 글이 남아 다시 닫을 수 있다. 지우는 동안에도 닫히지 않는다", async ({ page }) => {
  const { dialog, box, answer } = await saveNoteHeld(page);
  const focusInside = () => dialog.evaluate((el) => el.contains(document.activeElement));
  for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
  expect(await focusInside()).toBe(true);
  answer(500);
  await expect(dialog.getByTestId("note-error")).toBeVisible();
  await expect(box).toHaveValue("쓰던 메모");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // 지우기도 같은 길을 막는다
  await page.getByRole("button", { name: "1번째 행 소감 메모 달기" }).click();
  await box.fill("지울 메모");
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await page.getByRole("button", { name: "1번째 행 소감 메모 보기·고치기" }).click();
  const remove = await holdNotes(page);
  await dialog.getByRole("button", { name: "메모 지우기" }).click();
  await expect(box).toBeDisabled();
  for (const [, close] of CLOSE_WAYS) await close(page);
  await expect(dialog).toBeVisible();
  remove();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "1번째 행 소감 메모 달기" })).toBeVisible();
});

// 이슈 361: 메모 창은 저장·지우기가 도는 동안 닫히지 않으므로 답이 없어도 풀려야 한다. 시계는 page.clock으로 앞당긴다.
const NOTE_WRITES = "**/entries/*/notes**";
const ENTRY_READ = /\/api\/admin\/courses\/[^/]+\/entries\/[^/]+$/;

/** 다음 요청에 답하지 않는다. `processed`면 서버는 받아 처리한다. 돌려주는 약속은 그 요청이 간 뒤에 풀린다. */
async function neverAnswer(page: Page, url: string | RegExp, processed = false) {
  let arrived!: () => void;
  const sent = new Promise<void>((resolve) => (arrived = resolve));
  await page.route(
    url,
    async (route) => {
      if (processed) await route.fetch();
      arrived();
    },
    { times: 1 },
  );
  return { sent };
}

/** 메모를 지우는 시험의 시작: 저장한 메모의 창을 연다. */
async function openSavedNote(page: Page) {
  const { dialog, box } = await openGrading(page);
  await addNote(page).click();
  await box.fill("지울 메모");
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await editNote(page).click();
  return { dialog, box };
}

test("메모 창: 저장에 답이 없고 서버에도 안 들어갔으면 15초 뒤에 알리고 풀리며, 다시 저장하거나 닫을 수 있다", async ({ page }) => {
  await page.clock.install();
  const { dialog, box } = await openGrading(page);
  await addNote(page).click();
  await box.fill("쓰던 메모");
  const write = await neverAnswer(page, NOTE_WRITES);
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await write.sent;
  await page.clock.fastForward(13_000);
  await expect(box).toBeDisabled();
  await page.clock.fastForward(3_000);
  await expect(dialog.getByTestId("note-error")).toHaveText("메모를 저장하지 못했습니다. 다시 시도해 주세요.");
  await expect(box).toHaveValue("쓰던 메모");
  await expect(box).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await addNote(page).click();
  await box.fill("쓰던 메모");
  const again = await neverAnswer(page, NOTE_WRITES);
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await again.sent;
  await page.clock.fastForward(16_000);
  await expect(dialog.getByTestId("note-error")).toBeVisible();
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(editNote(page)).toBeVisible();
});

test("메모 창: 서버에 저장됐는데 답이 없으면 다시 읽어 확인하고 닫으며, 저장하지 않은 총점·교사 열 입력은 그대로다", async ({ page }) => {
  await page.clock.install();
  const { entry, dialog, box } = await openGrading(page);
  const score = page.getByLabel("총점", { exact: true });
  const opinion = page.getByLabel("1번째 행 교사 의견", { exact: true });
  await score.fill("7");
  await opinion.fill("저장 전 의견");
  const status = await page.getByTestId("entry-status").textContent();
  await addNote(page).click();
  await box.fill("  답 없는 메모\n둘째 줄  ");
  const write = await neverAnswer(page, NOTE_WRITES, true);
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await write.sent;
  // 그사이 학생 내용·점수·버전이 바뀌어도 다시 읽기는 메모만 받는다
  const db = createTestDb();
  await db.sheetEntry.update({ where: { id: entry.id }, data: { score: 9, version: { increment: 1 }, dataJson: { rows: [{ id: "r1", cells: { memo: "바나나" } }] } } });
  await db.$disconnect();
  await page.clock.fastForward(16_000);
  await expect(dialog).toHaveCount(0);
  await expect(editNote(page)).toBeVisible();
  await expect(score).toHaveValue("7");
  await expect(opinion).toHaveValue("저장 전 의견");
  await expect(page.getByTestId("entry-status")).toHaveText(status!);
  await expect(page.getByText("사과")).toBeVisible();
  await expect(page.getByText("바나나")).toHaveCount(0);
});

test("메모 창: 서버에서 지워졌는데 답이 없으면 다시 읽어 확인하고 닫는다", async ({ page }) => {
  await page.clock.install();
  const { dialog } = await openSavedNote(page);
  const remove = await neverAnswer(page, NOTE_WRITES, true);
  await dialog.getByRole("button", { name: "메모 지우기" }).click();
  await remove.sent;
  await page.clock.fastForward(16_000);
  await expect(dialog).toHaveCount(0);
  await expect(addNote(page)).toBeVisible();
});

test("메모 창: 지우기의 답도 다시 읽기도 실패한 뒤 다시 눌러 이미 지워졌다는 403이 오면 성공으로 닫는다", async ({ page }) => {
  await page.clock.install();
  const { dialog } = await openSavedNote(page);
  const remove = await neverAnswer(page, NOTE_WRITES, true);
  await page.route(ENTRY_READ, (route) => route.abort("connectionreset"), { times: 1 });
  await dialog.getByRole("button", { name: "메모 지우기" }).click();
  await remove.sent;
  await page.clock.fastForward(16_000);
  await expect(dialog.getByTestId("note-error")).toHaveText("메모가 지워졌는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
  const refused = page.waitForResponse((res) => res.request().method() === "DELETE" && res.status() === 403);
  await dialog.getByRole("button", { name: "메모 지우기" }).click();
  await refused;
  await expect(dialog).toHaveCount(0);
  await expect(addNote(page)).toBeVisible();
});

test("메모 창: 다시 읽기도 답이 없으면 10초 뒤에 저장됐는지 확인하지 못했다고 알리고 풀린다", async ({ page }) => {
  await page.clock.install();
  const { dialog, box } = await openGrading(page);
  await addNote(page).click();
  await box.fill("쓰던 메모");
  const write = await neverAnswer(page, NOTE_WRITES);
  const read = await neverAnswer(page, ENTRY_READ);
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await write.sent;
  await page.clock.fastForward(16_000);
  await read.sent;
  await expect(box).toBeDisabled();
  await page.clock.fastForward(11_000);
  await expect(dialog.getByTestId("note-error")).toHaveText("메모가 저장됐는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
  await expect(box).toHaveValue("쓰던 메모");
  await expect(box).toBeEnabled();
  await dialog.getByRole("button", { name: "닫기", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("메모 창: 지우기가 실패로 보인 뒤 고쳐 저장하면 다시 연 창에 새 글이 보인다", async ({ page }) => {
  const { dialog, box } = await openSavedNote(page);
  // 서버는 지웠지만 답도 다시 읽기도 끊긴다: 화면에는 지운 메모가 남아 있고, 저장하면 새 메모가 만들어진다
  await page.route(
    NOTE_WRITES,
    async (route) => {
      await route.fetch();
      await route.abort("connectionreset");
    },
    { times: 1 },
  );
  await page.route(ENTRY_READ, (route) => route.abort("connectionreset"), { times: 1 });
  await dialog.getByRole("button", { name: "메모 지우기" }).click();
  await expect(dialog.getByTestId("note-error")).toBeVisible();
  await box.fill("새 메모");
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await expect(dialog).toHaveCount(0);
  await editNote(page).click();
  await expect(box).toHaveValue("새 메모");
});

test("메모 창: 답을 못 받은 사이 로그인이 끝났으면 연결이 아니라 로그인을 안내한다", async ({ page }) => {
  const { dialog, box } = await openGrading(page);
  await addNote(page).click();
  await box.fill("쓰던 메모");
  await page.route(NOTE_WRITES, (route) => route.abort("connectionreset"), { times: 1 });
  await page.route(ENTRY_READ, (route) => route.fulfill({ status: 401, json: { error: { code: "unauthorized", message: "로그인이 필요합니다." } } }), { times: 1 });
  await dialog.getByRole("button", { name: "메모 저장" }).click();
  await expect(dialog.getByTestId("note-error")).toHaveText("로그인이 필요합니다.");
  await expect(box).toHaveValue("쓰던 메모");
});
