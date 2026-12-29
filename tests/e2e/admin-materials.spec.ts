import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, tryStudentLogin } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { pageFetch } from "./support/page-fetch";
import { traceInputs } from "./support/input-trace";

// 수업자료 게시판 교사 화면 E2E (이슈 #49, ADR 0018). iPad 1024×768과 크롬북 1366×768 모두에서 돈다.
// 구글 문서 링크는 서버가 실제 구글에 HEAD를 보내므로 이 시험에서는 붙이지 않는다(공개 검사는 tests/db/materials.test.ts가 fetch를 바꿔 끼워 확인한다).

test.describe.configure({ timeout: 150_000 });

const YEAR = 2090;
const READ_ONLY_YEAR = 2089;
const fixture = (name: string) => join(import.meta.dirname, "..", "fixtures", "files", name);
const YOUTUBE = "https://youtu.be/dQw4w9WgXcQ";

test("교사가 pdf 업로드와 유튜브 링크로 글을 작성하면 목록에 보이고, 공개하면 학생이 받을 수 있다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);

  // 강좌 목록에서 자료 화면으로
  await page.goto("/admin/courses");
  await page.getByRole("link", { name: `${course.subject} 1학년 1반 자료` }).click();
  await page.waitForURL(/\/materials$/);
  await expect(page.getByRole("heading", { name: `${course.subject} 1학년 1반 자료`, level: 1 })).toBeVisible();
  await expect(page.getByText("아직 자료가 없습니다")).toBeVisible();

  // 새 자료: 제목·본문, pdf 파일과 유튜브 링크를 대기열에 모았다가 저장할 때 함께 올라간다
  await page.getByRole("button", { name: "새 자료" }).click();
  const editor = page.getByRole("region", { name: "새 자료" });
  await editor.getByLabel("제목").fill("1단원 학습지");
  await editor.getByLabel("본문 (마크다운)").fill("## 안내\n학습지를 풀어 오세요.");
  await editor.getByLabel("첨부 파일 고르기").setInputFiles(fixture("sample.pdf"));
  await expect(editor.getByTestId("queued-attachment")).toContainText("sample.pdf");
  await editor.getByLabel(/링크 붙이기/).fill(YOUTUBE);
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await expect(editor.getByTestId("queued-attachment")).toHaveCount(2);
  // 분류(영상자료·문서자료)를 고르기 전에는 저장되지 않는다(ADR 0026). 미리 골라진 값이 없고 고르는 줄은 44px이다
  const save = editor.getByRole("button", { name: "저장", exact: true });
  for (const name of ["영상자료", "문서자료"]) await expect(editor.getByRole("radio", { name })).not.toBeChecked();
  await expect(save).toBeDisabled();
  await editor.getByLabel("제목").press("Enter"); // Enter 제출도 막힌다
  await expect(editor.getByText("분류를 골라야 저장할 수 있습니다.")).toBeVisible();
  await expect(page.getByTestId("material-row")).toHaveCount(0);
  expect((await editor.locator("label", { hasText: "문서자료" }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await editor.getByRole("radio", { name: "문서자료" }).check();
  await save.click();

  await expect(page.getByTestId("panel-message")).toContainText("자료를 저장했습니다. 비공개 상태");
  const row = page.getByTestId("material-row").filter({ hasText: "1단원 학습지" });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("비공개");
  await expect(row.getByTestId("material-category")).toHaveText("문서자료");
  await expect(row.getByTestId("material-files")).toHaveText("PDF 1 · 영상 1");

  // DB: 자료는 이 강좌 소속이고 파일(pdf)과 정규화한 유튜브 주소가 붙었다
  const db = createTestDb();
  let materialId: string;
  try {
    const material = await db.material.findFirstOrThrow({ where: { courseId: course.id, title: "1단원 학습지" }, include: { files: { orderBy: { sort: "asc" }, include: { blob: true } } } });
    materialId = material.id;
    expect(material).toMatchObject({ category: "document", published: false, pinned: false });
    expect(material.files.map((f) => [f.kind, f.externalUrl])).toEqual([
      ["pdf", null],
      ["video_link", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"],
    ]);
    expect(material.files[0].blob).toMatchObject({ originalName: "sample.pdf", mime: "application/pdf" });
  } finally {
    await db.$disconnect();
  }

  // 공개하기 전에는 학생에게 글도 첨부도 보이지 않는다
  const studentLogin = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(studentLogin.ok).toBe(true);
  const before = await pageFetch(studentLogin.page, `/api/courses/${course.id}/materials`);
  expect(before.status).toBe(200);
  expect((before.body as { materials: unknown[] }).materials).toEqual([]);
  expect((await pageFetch(studentLogin.page, `/api/courses/${course.id}/materials/${materialId}`)).status).toBe(403);

  // 공개
  await row.getByRole("button", { name: "1단원 학습지 공개하기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("학생에게 공개했습니다");
  await expect(row.locator("td").nth(2)).toHaveText("공개");

  const after = await pageFetch(studentLogin.page, `/api/courses/${course.id}/materials`);
  expect((after.body as { materials: { id: string; title: string; fileCount: number }[] }).materials).toMatchObject([{ id: materialId, title: "1단원 학습지", fileCount: 2 }]);
  const detail = (await pageFetch(studentLogin.page, `/api/courses/${course.id}/materials/${materialId}`)).body as {
    material: { bodyHtml: string; files: { id: string; kind: string; link: { embedUrl: string } | null }[] };
  };
  expect(detail.material).not.toHaveProperty("bodyMd");
  expect(detail.material.bodyHtml).toBe("<h2>안내</h2>\n<p>학습지를 풀어 오세요.</p>");
  expect(detail.material.files.map((f) => f.kind)).toEqual(["pdf", "video_link"]);
  expect(detail.material.files[1].link!.embedUrl).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&enablejsapi=1&playsinline=1");
  // 공개된 자료의 pdf는 학생이 받을 수 있다
  const pdf = await studentLogin.page.request.get(`/api/courses/${course.id}/files/${detail.material.files[0].id}`);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  await studentLogin.close();
});

test("저장한 자료를 수정한다: 첨부를 바로 올리고, 순서·이름을 바꾸고, 지우고, hwp만 올리면 pdf 안내가 나온다", async ({ page }) => {
  await traceInputs(page, 'input[aria-label$=" 이름"]'); // 이슈 241 진단
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let materialId: string;
  try {
    materialId = (await db.material.create({ data: { courseId: course.id, category: "document", title: "수정할 자료", bodyMd: "처음 본문" } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/materials`);
  await page.getByRole("button", { name: "수정할 자료 수정" }).click();
  const editor = page.getByRole("region", { name: "자료 수정" });
  await expect(editor.getByLabel("본문 (마크다운)")).toHaveValue("처음 본문");

  // 저장된 자료에는 고르는 즉시 올라간다(여러 개)
  await editor.getByLabel("첨부 파일 고르기").setInputFiles([fixture("sample.hwp"), fixture("sample.docx")]);
  await expect(editor.getByTestId("attachment")).toHaveCount(2);
  await expect(editor.getByTestId("hwp-guide")).toContainText("pdf로 저장한 파일도 함께 올려 주세요");
  await expect(editor.getByTestId("attachment").nth(1)).toContainText("pdf로 변환하는 중입니다"); // docx는 변환 대기
  // 거절되는 파일은 이유가 보이고 목록에 들어가지 않는다
  await editor.getByLabel("첨부 파일 고르기").setInputFiles({ name: "memo.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect(editor.getByTestId("editor-error")).toContainText("memo.txt");
  await expect(editor.getByTestId("attachment")).toHaveCount(2);

  // pdf를 더하면 안내가 사라진다
  await editor.getByLabel("첨부 파일 고르기").setInputFiles(fixture("sample.pdf"));
  await expect(editor.getByTestId("attachment")).toHaveCount(3);
  await expect(editor.getByTestId("hwp-guide")).toHaveCount(0);

  // 순서: pdf를 맨 위로 (두 번 올린다), 이름 바꾸기, 지우기
  await editor.getByRole("button", { name: "sample.pdf 위로" }).click();
  await expect(editor.getByTestId("attachment").nth(1)).toContainText("PDF");
  await editor.getByRole("button", { name: "sample.pdf 위로" }).click();
  await expect(editor.getByTestId("attachment").first()).toContainText("PDF");
  await editor.getByLabel("sample.pdf 이름").fill("1단원 학습지");
  await editor.getByRole("button", { name: "이름 저장" }).click();
  await expect(editor.getByLabel("1단원 학습지 이름")).toBeVisible();
  await editor.getByRole("button", { name: "sample.hwp 첨부 지우기" }).click();
  await expect(editor.getByTestId("attachment")).toHaveCount(2);

  // 저장하면 목록에 반영된다
  await expect(editor.getByRole("radio", { name: "문서자료" })).toBeChecked();
  await editor.getByRole("radio", { name: "영상자료" }).check();
  await editor.getByLabel("제목").fill("수정한 자료");
  await editor.getByLabel("목록 맨 위에 고정").check();
  await editor.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("자료를 저장했습니다.");
  const row = page.getByTestId("material-row").filter({ hasText: "수정한 자료" });
  await expect(row.getByTestId("material-files")).toHaveText("PDF 1 · docx 1");
  await expect(row.getByLabel("고정됨")).toBeVisible();
  await expect(row.getByTestId("material-category")).toHaveText("영상자료");

  // 자료를 지우면 파일도 함께 지워진다
  await row.getByRole("button", { name: "수정한 자료 지우기" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "지우기" }).click();
  await expect(page.getByTestId("panel-message")).toContainText("지웠습니다");
  await expect(page.getByTestId("material-row")).toHaveCount(0);
  const check = createTestDb();
  try {
    expect(await check.material.count({ where: { id: materialId } })).toBe(0);
    expect(await check.materialFile.count({ where: { materialId } })).toBe(0);
  } finally {
    await check.$disconnect();
  }
});

test("지원하지 않는 링크는 안내 문구가 나오고 입력이 남는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  try {
    await db.material.create({ data: { courseId: course.id, category: "document", title: "링크 시험" } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/materials`);
  await page.getByRole("button", { name: "링크 시험 수정" }).click();
  const editor = page.getByRole("region", { name: "자료 수정" });
  await editor.getByLabel(/링크 붙이기/).fill("https://example.com/video.mp4");
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await expect(editor.getByTestId("editor-error")).toContainText("지원하지 않는 주소입니다");
  await expect(editor.getByLabel(/링크 붙이기/)).toHaveValue("https://example.com/video.mp4");
  await expect(editor.getByTestId("attachment")).toHaveCount(0);
  // 유튜브는 붙는다
  await editor.getByLabel(/링크 붙이기/).fill(YOUTUBE);
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await expect(editor.getByTestId("attachment")).toHaveCount(1);
  await expect(editor.getByLabel("영상 (유튜브) 이름")).toBeVisible();
});

test("공개로 저장하면 첨부가 모두 붙은 뒤에 공개되고, 첨부가 실패하면 비공개로 남는다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/materials`);
  const stateOf = async (title: string) => {
    const db = createTestDb();
    try {
      const row = await db.material.findFirst({ where: { courseId: course.id, title }, include: { _count: { select: { files: true } } } });
      return row && { published: row.published, files: row._count.files };
    } finally {
      await db.$disconnect();
    }
  };

  // 첨부가 모두 붙으면 공개된다
  await page.getByRole("button", { name: "새 자료" }).click();
  let editor = page.getByRole("region", { name: "새 자료" });
  await editor.getByRole("radio", { name: "영상자료" }).check();
  await editor.getByLabel("제목").fill("바로 공개");
  await editor.getByLabel("학생에게 공개").check();
  await editor.getByLabel(/링크 붙이기/).fill(YOUTUBE);
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await editor.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("panel-message")).toHaveText("자료를 저장하고 공개했습니다.");
  expect(await stateOf("바로 공개")).toEqual({ published: true, files: 1 });

  // 첨부 하나가 실패하면 자료는 비공개로 남고, 실패한 첨부는 대기열에 남아 안내가 나온다
  await page.getByRole("button", { name: "새 자료" }).click();
  editor = page.getByRole("region", { name: "새 자료" });
  await editor.getByRole("radio", { name: "영상자료" }).check();
  await editor.getByLabel("제목").fill("첨부 실패");
  await editor.getByLabel("학생에게 공개").check();
  await editor.getByLabel(/링크 붙이기/).fill(YOUTUBE);
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await editor.getByLabel(/링크 붙이기/).fill("https://example.com/video.mp4");
  await editor.getByRole("button", { name: "링크 붙이기" }).click();
  await editor.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByTestId("editor-error")).toContainText("자료는 비공개로 저장했지만 첨부 일부를 붙이지 못했습니다");
  await expect(page.getByTestId("queued-attachment")).toHaveCount(1);
  expect(await stateOf("첨부 실패")).toEqual({ published: false, files: 1 });
});

test("읽기 전용 학년도의 자료 화면은 쓰기 버튼이 꺼지고 안내가 나온다", async ({ page }) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(READ_ONLY_YEAR, true));
  const db = createTestDb();
  try {
    await db.material.create({ data: { courseId: course.id, category: "document", title: "지난 학년 자료", published: true } });
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  await page.goto(`/admin/courses/${course.id}/materials`);
  await expect(page.getByText("읽기 전용 학년도입니다")).toBeVisible();
  await expect(page.getByRole("button", { name: "새 자료" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "지난 학년 자료 지우기" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "지난 학년 자료 비공개로 바꾸기" })).toBeDisabled();
  // 열어서 볼 수는 있지만 입력과 저장은 막혀 있다
  await page.getByRole("button", { name: "지난 학년 자료 수정" }).click();
  const editor = page.getByRole("region", { name: "자료 수정" });
  await expect(editor.getByLabel("제목")).toBeDisabled();
  await expect(editor.getByRole("button", { name: "저장", exact: true })).toBeDisabled();
  // 서버도 409다
  const res = await page.request.post(`/api/admin/courses/${course.id}/materials`, {
    data: { category: "document", title: "x" },
    headers: { origin: new URL(page.url()).origin },
  });
  expect(res.status()).toBe(409);
});

test("교사 B가 교사 A 강좌의 자료 화면 주소를 열면 403 화면이고, 자료 API도 403이다", async ({ page }) => {
  const a = await createTeacherAccount("active");
  const b = await createTeacherAccount("active");
  const course = await createCourseFor(a.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let materialId: string;
  try {
    materialId = (await db.material.create({ data: { courseId: course.id, category: "document", title: "A의 자료", published: true } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, b);
  const response = await page.goto(`/admin/courses/${course.id}/materials`);
  expect(response!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  expect((await pageFetch(page, `/api/admin/courses/${course.id}/materials`)).status).toBe(403);
  expect((await pageFetch(page, `/api/admin/courses/${course.id}/materials/${materialId}`, { method: "DELETE" })).status).toBe(403);
});

// 자료 첨부 업로드 경로는 proxy의 matcher에서 빠져 있다(ADR 0019). 10MB(Next가 proxy를 지나는 본문을 자르는 한도)를 넘는 파일이 잘리지 않고, 응답의 CSP가 하나인지 본다.
test("자료 첨부 업로드는 10MB를 넘어도 잘리지 않고, 성공·오류 응답의 CSP가 각각 하나다", async ({ page }) => {
  const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const cspValues = (headers: { name: string; value: string }[]) => headers.filter((h) => h.name.toLowerCase() === "content-security-policy").map((h) => h.value);
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const db = createTestDb();
  let materialId: string;
  try {
    materialId = (await db.material.create({ data: { courseId: course.id, category: "document", title: "큰 파일" } })).id;
  } finally {
    await db.$disconnect();
  }
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;
  const url = `/api/admin/courses/${course.id}/materials/${materialId}/files`;

  const size = 12 * 1024 * 1024;
  const bytes = Buffer.alloc(size);
  Buffer.from("%PDF-1.4\n").copy(bytes);
  const ok = await page.request.post(`${url}?name=${encodeURIComponent("큰 자료.pdf")}`, {
    data: bytes,
    headers: { "content-type": "application/octet-stream", origin },
    timeout: 120_000,
  });
  expect(ok.status(), await ok.text()).toBe(201);
  expect(cspValues(ok.headersArray())).toEqual([API_CSP]);
  expect(((await ok.json()) as { file: { blob: { size: number } } }).file.blob.size).toBe(size);

  const rejected = await page.request.post(`${url}?name=a.png`, { data: "x", headers: { "content-type": "application/octet-stream", origin } });
  expect(rejected.status()).toBe(415);
  expect(cspValues(rejected.headersArray())).toEqual([API_CSP]);
  const link = await page.request.post(url, { data: { url: YOUTUBE }, headers: { origin } });
  expect(link.status()).toBe(201);
  expect(cspValues(link.headersArray())).toEqual([API_CSP]);
  // 같은 경로의 PATCH(순서 변경)도 이 경로의 응답이라 라우트가 CSP를 붙인다
  const fileId = ((await link.json()) as { file: { id: string } }).file.id;
  const pdfId = ((await (await page.request.get(`/api/admin/courses/${course.id}/materials/${materialId}`)).json()) as { material: { files: { id: string; kind: string }[] } }).material.files.find((f) => f.kind === "pdf")!.id;
  const reordered = await page.request.patch(url, { data: { order: [fileId, pdfId] }, headers: { origin } });
  expect(reordered.status(), await reordered.text()).toBe(200);
  expect(cspValues(reordered.headersArray())).toEqual([API_CSP]);
  // 하위 경로(첨부 한 건)는 proxy를 거치며 CSP는 역시 하나다
  const deleted = await page.request.delete(`${url}/${fileId}`, { headers: { origin } });
  expect(deleted.status()).toBe(200);
  expect(cspValues(deleted.headersArray())).toEqual([API_CSP]);
});
