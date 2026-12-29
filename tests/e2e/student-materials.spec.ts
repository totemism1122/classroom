import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Frame, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, tryStudentLogin } from "./support/admin";
import { hydrated, watchViolations } from "./support/csp-watch";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";
import { pdfWithKoreanCMapFont, pdfWithPages } from "./support/pdf-fixtures";

// 학생 자료 화면과 뷰어 E2E (이슈 #50, ADR 0018·0019). iPad(WebKit 1024×768)·크롬북(Chromium 1366×768) 모두에서 돈다.
// 확인할 것: PDF.js가 첫 쪽을 canvas에 그린다(쪽 이동·확대·한글 cMap 포함), iframe 주소(nocookie·rel=0), 영상 이어보기가 외부 SDK 없이 iframe postMessage만으로 동작하고
// securitypolicyviolation이 0이다, 미공개 글 주소는 막힌다, 교사 미리보기가 같은 뷰어를 쓴다.
// 외부망 없이 돌린다: 유튜브·Vimeo·구글 문서 호스트는 Playwright route로 같은 호스트의 가짜 문서(메시지를 받고 보내는 작은 페이지)를 준다.
// CSP는 요청을 보내기 전에 판정하므로 frame-src 위반 여부는 진짜와 같게 나온다. 실제 재생은 실기기 관문(#57)에서 확인한다. Vimeo 가짜 문서는 실제 플레이어에서 관찰한 형식을 따른다(VIMEO_STUB, #84).

test.describe.configure({ timeout: 180_000 });

const YEAR = 2088;
const fixture = (name: string) => join(import.meta.dirname, "..", "fixtures", "files", name);
const YOUTUBE_ID = "dQw4w9WgXcQ";
const GDOC_PREVIEW = "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/preview";
const YOUTUBE_ORIGIN = "https://www.youtube-nocookie.com";
const VIMEO_ORIGIN = "https://player.vimeo.com";

// ---- 가짜 외부 호스트 ----
// 영상 iframe 문서: 부모가 보낸 메시지를 window.__received에 쌓고, 시험이 window.__emit(...)으로 부모에게 메시지를 보낸다(진짜 플레이어의 역할).
const PLAYER_STUB = `<!doctype html><title>stub</title><script>
window.__received = [];
window.addEventListener("message", function (e) { window.__received.push({ origin: e.origin, type: typeof e.data, data: e.data }); });
window.__emit = function (message) { parent.postMessage(typeof message === "string" ? message : JSON.stringify(message), "*"); };
</script>`;

// Vimeo iframe 문서: 실제 플레이어(2026-11-07 관찰, #84)처럼 보낸 쪽의 형식을 따라 답한다. 부모가 객체로 말 걸면 객체로(timeupdate·ended), JSON 문자열로 말 걸면 문자열로 옛 이름(playProgress·finish)으로 답하고,
// ready는 로드 때 항상 문자열로 보낸다. 시험은 window.__emit({ event: "timeupdate", data })처럼 객체 형식의 이벤트를 주면 된다.
const VIMEO_STUB = `<!doctype html><title>stub</title><script>
window.__received = [];
var lastType = "object";
var LEGACY = { timeupdate: "playProgress", ended: "finish" };
window.addEventListener("message", function (e) { lastType = typeof e.data; window.__received.push({ origin: e.origin, type: lastType, data: e.data }); });
window.__emit = function (message) {
  if (lastType === "string") parent.postMessage(JSON.stringify(Object.assign({}, message, { event: LEGACY[message.event] || message.event })), "*");
  else parent.postMessage(message, "*");
};
parent.postMessage(JSON.stringify({ event: "ready" }), "*");
</script>`;

async function stubExternalHosts(page: Page): Promise<{ scripts: string[] }> {
  const local = new Set(["localhost", "127.0.0.1"]);
  await page.route((url) => !local.has(url.hostname), (route) => route.abort()); // 먼저 등록: 뒤에 등록한 route가 우선한다
  const html = (body: string) => (route: Route) => route.fulfill({ contentType: "text/html", body });
  await page.route(`${YOUTUBE_ORIGIN}/**`, html(PLAYER_STUB));
  await page.route(`${VIMEO_ORIGIN}/video/**`, html(VIMEO_STUB));
  await page.route("https://docs.google.com/**", html("<!doctype html><title>stub</title>"));
  // 이 앱이 외부 호스트의 스크립트를 부르면 여기에 남는다(영상 SDK는 불러오지 않는다)
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (!local.has(new URL(request.url()).hostname) && request.resourceType() === "script") scripts.push(request.url());
  });
  return { scripts };
}

const playerFrame = (page: Page, origin: string): Frame | undefined => page.frames().find((frame) => frame.url().startsWith(`${origin}/`));
async function waitForFrame(page: Page, origin: string): Promise<Frame> {
  await expect.poll(() => playerFrame(page, origin) !== undefined, { message: `${origin} iframe` }).toBe(true);
  return playerFrame(page, origin)!;
}
const received = (frame: Frame) => frame.evaluate(() => (window as unknown as { __received: { origin: string; type: string; data: unknown }[] }).__received);
const emit = (frame: Frame, message: unknown) => frame.evaluate((m) => (window as unknown as { __emit(m: unknown): void }).__emit(m), message);

/** 로그인 직후 화면이 하이드레이션을 끝내고 prefetch(RSC) 요청이 잠잠해질 때까지 기다린다. 진행 중인 요청이 있는 채 goto하면 WebKit이 끊긴 fetch를 미처리 오류로 올린다. */
async function settle(page: Page): Promise<void> {
  await hydrated(page);
  await page.waitForLoadState("networkidle");
}

// ---- 교사 API로 자료 만들기 ----
type Seeded = { id: string; files: { id: string; kind: string; title: string }[] };
type Attachment = { path: string; name: string } | { bytes: Buffer; name: string } | { url: string };

async function seedMaterial(request: APIRequestContext, origin: string, courseId: string, spec: { title: string; category?: "video" | "document"; bodyMd?: string; published: boolean; attachments: Attachment[] }): Promise<Seeded> {
  const base = `/api/admin/courses/${courseId}/materials`;
  const headers = { origin };
  const created = await request.post(base, { data: { category: spec.category ?? "document", title: spec.title, bodyMd: spec.bodyMd ?? "", pinned: false, published: false }, headers });
  expect(created.status(), await created.text()).toBe(201);
  const id = ((await created.json()) as { material: { id: string } }).material.id;
  const files: Seeded["files"] = [];
  for (const attachment of spec.attachments) {
    const response =
      "url" in attachment
        ? await request.post(`${base}/${id}/files`, { data: { url: attachment.url }, headers })
        : await request.post(`${base}/${id}/files?name=${encodeURIComponent(attachment.name)}`, {
            data: "bytes" in attachment ? attachment.bytes : readFileSync(attachment.path),
            headers: { ...headers, "content-type": "application/octet-stream" },
          });
    expect(response.status(), await response.text()).toBe(201);
    files.push(((await response.json()) as { file: Seeded["files"][number] }).file);
  }
  if (spec.published) {
    const patched = await request.patch(`${base}/${id}`, { data: { published: true }, headers });
    expect(patched.status(), await patched.text()).toBe(200);
  }
  return { id, files };
}

/** 구글 문서는 서버가 구글에 HEAD를 보내므로 API로 붙이지 않고 DB에 직접 넣는다(외부망 없이). */
async function addGdocLink(materialId: string): Promise<string> {
  const db = createTestDb();
  try {
    return (await db.materialFile.create({ data: { materialId, kind: "gdoc_link", title: "구글 문서 자료", externalUrl: GDOC_PREVIEW, linkPublic: true, sort: 99 } })).id;
  } finally {
    await db.$disconnect();
  }
}

async function createTestDbStudentId(courseId: string): Promise<string> {
  const db = createTestDb();
  try {
    return (await db.student.findFirstOrThrow({ where: { courseId }, select: { id: true } })).id;
  } finally {
    await db.$disconnect();
  }
}

/** canvas에서 어두운(글자·도형) 픽셀 수. */
const darkPixels = (canvas: ReturnType<Page["locator"]>) =>
  canvas.evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255 && data[i] < 100 && data[i + 1] < 100 && data[i + 2] < 100) count++;
    return count;
  });

const SANDBOXED = "sandbox; default-src 'none'";

test("학생: 본문·pdf(canvas)·변환 안내·hwp 안내·구글 문서·영상이 보이고, 외부 스크립트 없이 CSP 위반이 0이다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;
  const material = await seedMaterial(page.request, origin, course.id, {
    title: "1단원 학습지",
    bodyMd: "## 안내\n학습지를 풀어 오세요. $x^2$",
    published: true,
    attachments: [
      { bytes: pdfWithPages(4), name: "학습지.pdf" },
      { path: fixture("sample.docx"), name: "sample.docx" },
      { path: fixture("sample.hwp"), name: "sample.hwp" },
      { url: `https://youtu.be/${YOUTUBE_ID}` },
      { url: "https://vimeo.com/123456789" },
    ],
  });
  await addGdocLink(material.id);

  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await settle(sp);
  const external = await stubExternalHosts(sp);
  const settled = await watchViolations(sp);

  // 목록 → 글
  await sp.goto(`/courses/${course.id}/materials?tab=document`);
  await expect(sp.getByRole("heading", { name: "수업자료", level: 1 })).toBeVisible();
  await sp.getByTestId("material-item").filter({ hasText: "1단원 학습지" }).click();
  await sp.waitForURL(`**/courses/${course.id}/materials/${material.id}`);
  await settle(sp);

  const response = (await sp.goto(`/courses/${course.id}/materials/${material.id}`))!;
  expect(response.status()).toBe(200);
  await hydrated(sp);
  await expect(sp.getByRole("heading", { name: "1단원 학습지", level: 1 })).toBeVisible();

  // 본문: 서버가 렌더한 HTML(제목·수식)
  const body = sp.getByTestId("material-body");
  await expect(body.getByRole("heading", { name: "안내" })).toBeVisible();
  await expect(body).toContainText("학습지를 풀어 오세요.");
  await expect(body.locator(".katex")).toHaveCount(1);

  // pdf: 첫 쪽이 canvas에 그려지고(검은 사각형), 멀리 있는 쪽은 스크롤해서 가까워질 때 그려진다
  const pdf = sp.getByTestId("attachment-view").filter({ hasText: "학습지.pdf" });
  await expect(pdf.getByTestId("pdf-viewer")).toHaveAttribute("data-state", "ready");
  const first = pdf.locator('[data-testid="pdf-page"][data-page="1"]');
  await expect(first).toHaveAttribute("data-rendered", "true");
  await expect(pdf.getByTestId("pdf-page")).toHaveCount(4);
  const canvas = first.locator("canvas");
  expect(await canvas.evaluate((c: HTMLCanvasElement) => c.width), "canvas 폭").toBeGreaterThan(100);
  expect(await darkPixels(canvas), "쪽의 검은 사각형이 그려졌다").toBeGreaterThan(1000);
  const last = pdf.locator('[data-testid="pdf-page"][data-page="4"]');
  await expect(last).toHaveAttribute("data-rendered", "false");
  await last.scrollIntoViewIfNeeded();
  await expect(last).toHaveAttribute("data-rendered", "true");
  await expect(pdf.getByRole("link", { name: /^내려받기/ })).toHaveAttribute("href", `/api/courses/${course.id}/files/${material.files[0].id}`);
  const open = pdf.getByRole("link", { name: "새 창에서 열기" });
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", /noopener/);
  await expect(open).toHaveAttribute("href", `/api/courses/${course.id}/files/${material.files[0].id}`);

  // 직접 열기: 파일 응답은 sandbox CSP 하나, inline pdf다(Chrome 내장 뷰어에서 열리는지는 ADR 0019 #50에 적은 실측을 따른다)
  const direct = await sp.request.get(`/api/courses/${course.id}/files/${material.files[0].id}`);
  expect(direct.status()).toBe(200);
  expect(direct.headers()["content-type"]).toBe("application/pdf");
  expect(direct.headers()["content-disposition"]).toMatch(/^inline;/);
  expect(direct.headers()["content-security-policy"]).toBe(SANDBOXED);

  // docx: 변환이 아직 없으니(워커 없음) 안내와 원본 내려받기, canvas는 없다. hwp: 안내와 내려받기
  const docx = sp.getByTestId("attachment-view").filter({ hasText: "sample.docx" });
  await expect(docx).toContainText("pdf로 바꾸는 중입니다");
  await expect(docx.getByRole("link", { name: /^원본 내려받기/ })).toHaveAttribute("href", `/api/courses/${course.id}/files/${material.files[1].id}`);
  await expect(docx.locator("canvas")).toHaveCount(0);
  const hwp = sp.getByTestId("attachment-view").filter({ hasText: "sample.hwp" });
  await expect(hwp).toContainText("한글(hwp) 파일은 이 화면에서 열 수 없습니다");
  await expect(hwp.getByRole("link", { name: /^원본 내려받기/ })).toBeVisible();

  // iframe 주소: 서버가 정규화한 값 + 이어보기용 origin(유튜브), Vimeo player, 구글 문서 preview
  const youtube = sp.locator(`iframe[src^="${YOUTUBE_ORIGIN}/"]`);
  await expect(youtube).toHaveCount(1);
  const youtubeUrl = new URL((await youtube.getAttribute("src"))!);
  expect(youtubeUrl.origin + youtubeUrl.pathname).toBe(`${YOUTUBE_ORIGIN}/embed/${YOUTUBE_ID}`);
  expect(youtubeUrl.searchParams.get("rel")).toBe("0");
  expect(youtubeUrl.searchParams.get("enablejsapi")).toBe("1");
  expect(youtubeUrl.searchParams.get("origin")).toBe(new URL(sp.url()).origin);
  await expect(sp.locator(`iframe[src^="${VIMEO_ORIGIN}/"]`)).toHaveAttribute("src", `${VIMEO_ORIGIN}/video/123456789?dnt=1`);
  await expect(sp.getByTestId("gdoc-frame")).toHaveAttribute("src", GDOC_PREVIEW);

  // 이어보기는 iframe과의 postMessage로만 한다: 유튜브에는 listening 인사, Vimeo에는 이벤트 구독을 보내고(대상 origin은 이 사이트의 iframe 문서가 받은 값),
  // 외부 호스트의 스크립트는 하나도 부르지 않는다
  const ytFrame = await waitForFrame(sp, YOUTUBE_ORIGIN);
  await expect.poll(async () => (await received(ytFrame)).map((m) => JSON.parse(m.data as string).event), { message: "유튜브 iframe이 받은 메시지" }).toContain("listening");
  expect((await received(ytFrame))[0].origin).toBe(new URL(sp.url()).origin);
  const vimeoFrame = await waitForFrame(sp, VIMEO_ORIGIN);
  await expect.poll(async () => (await received(vimeoFrame)).map((m) => m.data), { message: "Vimeo iframe이 받은 메시지" }).toContainEqual({ method: "addEventListener", value: "timeupdate" });
  expect((await received(vimeoFrame)).map((m) => m.type), "Vimeo에는 객체로 말 건다(문자열이면 옛 이름으로 답해 이어보기가 안 된다)").toEqual(expect.not.arrayContaining(["string"]));
  expect(external.scripts, "외부 스크립트 요청").toEqual([]);

  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

test("PDF 뷰어: 쪽 이동(이전·다음·번호)과 확대·축소·폭 맞춤은 그 배율로 다시 그리고, 버튼은 44px 이상이다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "여러 쪽 자료",
    published: true,
    attachments: [{ bytes: pdfWithPages(4), name: "여러쪽.pdf" }],
  });
  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await settle(sp);
  const settled = await watchViolations(sp);
  await sp.goto(`/courses/${course.id}/materials/${material.id}`);
  await hydrated(sp);

  const viewer = sp.getByTestId("pdf-viewer");
  const toolbar = viewer.getByRole("toolbar");
  const pageInput = toolbar.getByRole("spinbutton", { name: "쪽 번호" });
  const pageAt = (n: number) => viewer.locator(`[data-testid="pdf-page"][data-page="${n}"]`);
  const canvasOf = (n: number) => pageAt(n).locator("canvas");
  await expect(pageAt(1)).toHaveAttribute("data-rendered", "true");
  await expect(pageInput).toHaveValue("1");
  await expect(toolbar).toContainText("/ 4");
  await expect(toolbar.getByRole("button", { name: "이전 쪽" })).toBeDisabled();
  await expect(toolbar.getByTestId("pdf-zoom")).toHaveText("100%");

  // 터치 대상 44px
  for (const name of ["이전 쪽", "다음 쪽", "축소", "확대"]) {
    const box = (await toolbar.getByRole("button", { name }).boundingBox())!;
    expect(box.height, name).toBeGreaterThanOrEqual(44);
    expect(box.width, name).toBeGreaterThanOrEqual(44);
  }
  expect((await pageInput.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // 다음 쪽 · 번호 입력
  await toolbar.getByRole("button", { name: "다음 쪽" }).click();
  await expect(pageInput).toHaveValue("2");
  await expect(pageAt(2)).toHaveAttribute("data-rendered", "true");
  expect((await pageAt(2).boundingBox())!.y, "이동한 쪽이 화면 위쪽에 온다").toBeLessThan(200);
  await pageInput.fill("4");
  await pageInput.press("Enter");
  await expect(pageInput).toHaveValue("4");
  await expect(pageAt(4)).toHaveAttribute("data-rendered", "true");
  await expect(toolbar.getByRole("button", { name: "다음 쪽" })).toBeDisabled();
  await toolbar.getByRole("button", { name: "이전 쪽" }).click();
  await expect(pageInput).toHaveValue("3");
  await pageInput.fill("99"); // 범위 밖은 끝 쪽으로
  await pageInput.press("Enter");
  await expect(pageInput).toHaveValue("4");

  // 확대: 화면 크기와 그리는 해상도가 함께 커진다(다시 그린다)
  await toolbar.getByRole("button", { name: "이전 쪽" }).click();
  await toolbar.getByRole("button", { name: "이전 쪽" }).click();
  await toolbar.getByRole("button", { name: "이전 쪽" }).click();
  await expect(pageInput).toHaveValue("1");
  await expect(pageAt(1)).toHaveAttribute("data-rendered", "true");
  const before = await canvasOf(1).evaluate((c: HTMLCanvasElement) => ({ bitmap: c.width, css: c.getBoundingClientRect().width }));
  await toolbar.getByRole("button", { name: "확대" }).click();
  await expect(toolbar.getByTestId("pdf-zoom")).toHaveText("125%");
  await expect.poll(() => canvasOf(1).evaluate((c: HTMLCanvasElement) => c.width), { message: "확대하면 비트맵을 더 크게 다시 그린다" }).toBeGreaterThan(before.bitmap * 1.2);
  await expect(pageAt(1)).toHaveAttribute("data-rendered", "true");
  const zoomed = await canvasOf(1).evaluate((c: HTMLCanvasElement) => ({ bitmap: c.width, css: c.getBoundingClientRect().width }));
  expect(zoomed.css).toBeGreaterThan(before.css * 1.2);
  expect(zoomed.bitmap / zoomed.css, "해상도 비(흐려지지 않았다)").toBeGreaterThanOrEqual(before.bitmap / before.css - 0.05);
  expect(await darkPixels(canvasOf(1))).toBeGreaterThan(1000);

  // 많이 확대하면 가로로 스크롤되고, 축소·폭 맞춤으로 돌아온다
  for (let i = 0; i < 3; i++) await toolbar.getByRole("button", { name: "확대" }).click();
  await expect(toolbar.getByTestId("pdf-zoom")).toHaveText("300%");
  await expect(toolbar.getByRole("button", { name: "확대" })).toBeDisabled();
  expect(await viewer.locator("div.overflow-x-auto").evaluate((e) => e.scrollWidth > e.clientWidth), "확대하면 가로 스크롤").toBe(true);
  await toolbar.getByRole("button", { name: "축소" }).click();
  await expect(toolbar.getByTestId("pdf-zoom")).toHaveText("200%");
  await toolbar.getByRole("button", { name: "폭 맞춤" }).click();
  await expect(toolbar.getByTestId("pdf-zoom")).toHaveText("100%");
  await expect.poll(() => canvasOf(1).evaluate((c: HTMLCanvasElement) => Math.round(c.getBoundingClientRect().width))).toBe(Math.round(before.css));
  await expect(toolbar.getByRole("button", { name: "폭 맞춤" })).toBeDisabled();

  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

test("한글 pdf: 글꼴을 내장하지 않고 predefined CMap(UniKS-UCS2-H)만 쓰는 문서도 cMap을 같은 출처에서 받아 글자가 그려진다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "한글 공문",
    published: true,
    attachments: [{ bytes: pdfWithKoreanCMapFont(), name: "공문.pdf" }],
  });
  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await settle(sp);
  const settled = await watchViolations(sp);
  const cmapResponses: { url: string; status: number }[] = [];
  sp.on("response", (response) => {
    if (/\/pdfjs\/[^/]+\/(cmaps|standard_fonts)\//.test(response.url())) cmapResponses.push({ url: response.url(), status: response.status() });
  });

  await sp.goto(`/courses/${course.id}/materials/${material.id}`);
  await hydrated(sp);
  const page1 = sp.locator('[data-testid="pdf-page"][data-page="1"]');
  await expect(page1).toHaveAttribute("data-rendered", "true");
  expect(await darkPixels(page1.locator("canvas")), "글자(ABC)가 그려졌다").toBeGreaterThan(500);
  const cmap = cmapResponses.filter((r) => r.url.includes("/cmaps/UniKS-UCS2-H.bcmap"));
  expect(cmap, "UniKS-UCS2-H cMap 요청").not.toHaveLength(0);
  expect(cmap.every((r) => r.status === 200), JSON.stringify(cmapResponses)).toBe(true);
  expect(new URL(cmap[0].url).origin, "같은 출처").toBe(new URL(sp.url()).origin);
  expect(cmapResponses.filter((r) => r.status !== 200)).toEqual([]);
  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

test("이어보기: 재생 위치를 iframe 메시지로만 받아 5초마다 이 기기에 저장하고, 위조 메시지는 무시하며, 다시 열면 그 위치에서 시작하고, 저장소가 막혀도 화면은 그대로다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "영상 자료",
    category: "video",
    published: true,
    attachments: [{ url: `https://youtu.be/${YOUTUBE_ID}` }, { url: "https://vimeo.com/123456789" }],
  });
  const [youtubeFile, vimeoFile] = material.files;

  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await settle(sp);
  const external = await stubExternalHosts(sp);
  const settled = await watchViolations(sp);
  const studentId = await createTestDbStudentId(course.id);
  const youtubeKey = `classroom.video.${studentId}.${youtubeFile.id}`;
  const vimeoKey = `classroom.video.${studentId}.${vimeoFile.id}`;
  const read = (key: string) => sp.evaluate((k) => localStorage.getItem(k), key);
  const pageOrigin = new URL(baseURL!).origin;

  await sp.goto(`/courses/${course.id}/materials/${material.id}`);
  await hydrated(sp);
  const youtubeSrc = async () => new URL((await sp.locator(`iframe[src^="${YOUTUBE_ORIGIN}/"]`).getAttribute("src"))!);
  expect((await youtubeSrc()).searchParams.has("start"), "저장된 위치가 없으면 start 없음").toBe(false);
  const ytFrame = await waitForFrame(sp, YOUTUBE_ORIGIN);

  // 위조: 이 페이지(부모 창 자신)가 보낸 메시지는 iframe이 보낸 것이 아니므로 무시한다
  await sp.evaluate(() => window.postMessage(JSON.stringify({ event: "infoDelivery", info: { currentTime: 500, duration: 600, playerState: 1 } }), "*"));
  await sp.waitForTimeout(5_500);
  expect(await read(youtubeKey), "iframe이 아닌 곳의 메시지는 받지 않는다").toBeNull();

  // 유튜브: 재생 중(상태 1)이면 5초 간격으로 현재 위치를 쓴다. 숫자가 아닌 값은 받지 않는다
  await emit(ytFrame, { event: "infoDelivery", info: { currentTime: "999", duration: 600, playerState: 1 } });
  await emit(ytFrame, { event: "infoDelivery", info: { currentTime: 42.8, duration: 600, playerState: 1 } });
  await expect.poll(() => read(youtubeKey), { timeout: 12_000, message: "유튜브 위치가 저장된다" }).toBe("42");
  // 일시정지로 바뀌는 순간 쓰고, 그 뒤 간격 저장은 없다
  await emit(ytFrame, { event: "onStateChange", info: 2 });
  await emit(ytFrame, { event: "infoDelivery", info: { currentTime: 99 } });
  await sp.waitForTimeout(5_500);
  expect(await read(youtubeKey)).toBe("42");

  // Vimeo: 첫 timeupdate는 바로, 5초 안의 다음 것은 쓰지 않는다
  const vimeoFrame = await waitForFrame(sp, VIMEO_ORIGIN);
  await emit(vimeoFrame, { event: "timeupdate", data: { seconds: 77.4, duration: 600, percent: 0.1 } });
  await expect.poll(() => read(vimeoKey)).toBe("77");
  await emit(vimeoFrame, { event: "timeupdate", data: { seconds: 80, duration: 600, percent: 0.1 } });
  await sp.waitForTimeout(300);
  expect(await read(vimeoKey), "5초 안의 두 번째 이벤트는 쓰지 않는다").toBe("77");
  // ended를 받으면 지운다. 시드 기본 영상은 반복 재생이라 실제로는 ended가 오지 않고 끝 5초 안의 위치가 기록을 지운다(그 경로는 tests/unit/video-players.test.ts가 본다)
  await emit(vimeoFrame, { event: "ended" });
  await expect.poll(() => read(vimeoKey)).toBeNull();

  // 다시 열면 저장된 위치에서 시작한다(유튜브 start, 저장이 없는 Vimeo는 그대로)
  await sp.reload();
  await hydrated(sp);
  const reopened = await youtubeSrc();
  expect(reopened.origin + reopened.pathname).toBe(`${YOUTUBE_ORIGIN}/embed/${YOUTUBE_ID}`);
  expect(reopened.searchParams.get("rel")).toBe("0");
  expect(reopened.searchParams.get("start")).toBe("42");
  expect(reopened.searchParams.get("origin")).toBe(pageOrigin);
  await expect(sp.locator(`iframe[src^="${VIMEO_ORIGIN}/"]`)).toHaveAttribute("src", `${VIMEO_ORIGIN}/video/123456789?dnt=1`);

  // 키는 학생 id와 첨부 id로 만든다: 이 기기에는 이 학생의 유튜브 위치 하나뿐이다
  const keys = await sp.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("classroom.video.")));
  expect(keys).toEqual([youtubeKey]);
  expect(await read(youtubeKey)).toBe("42");
  expect(external.scripts, "외부 스크립트 요청").toEqual([]);

  // 저장소 접근이 막혀도(사생활 보호 모드 등) 화면은 그대로 뜨고 오류가 없다. 로그인 직후의 prefetch가 끝난 뒤 링크를 눌러 옮겨 간다
  const blocked = await newGuestContext(browser, baseURL!, testInfo);
  const bp = await blocked.newPage();
  const errors: string[] = [];
  bp.on("pageerror", (error) => errors.push(error.message));
  await bp.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new DOMException("denied", "SecurityError");
      },
    });
  });
  await stubExternalHosts(bp);
  await bp.goto("/login");
  await bp.getByLabel("개별 코드").fill(student.code);
  await bp.waitForURL(/\/courses\//);
  await settle(bp);
  await bp.getByRole("link", { name: "수업자료", exact: true }).click();
  await bp.waitForURL(`**/courses/${course.id}/materials`);
  await bp.getByTestId("material-item").filter({ hasText: "영상 자료" }).click();
  await bp.waitForURL(`**/courses/${course.id}/materials/${material.id}`);
  await expect(bp.locator(`iframe[src^="${YOUTUBE_ORIGIN}/"]`)).toBeVisible(); // 링크로 옮겨 온 화면이라 networkidle을 기다리지 않는다(영상 iframe이 이어서 열린다)
  const blockedSrc = await bp.locator(`iframe[src^="${YOUTUBE_ORIGIN}/"]`).getAttribute("src");
  expect(blockedSrc).toBe(`${YOUTUBE_ORIGIN}/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1&playsinline=1`);
  expect(errors).toEqual([]);
  await blocked.close();

  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

test("학생 목록은 공개된 글만 고정 먼저 보여 주고, 미공개·다른 강좌·없는 글 주소는 모두 같은 403 화면이며, 로그인하지 않으면 로그인 화면으로 간다", async ({ browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const year = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacher.id, year);
  const otherCourse = await createCourseFor(teacher.id, year);
  const [student] = await addStudentsTo(course.id, [1]);
  const db = createTestDb();
  let hidden: string, foreign: string, shown: string;
  try {
    shown = (await db.material.create({ data: { courseId: course.id, category: "document", title: "일반 공개 글", published: true } })).id;
    await db.material.create({ data: { courseId: course.id, category: "document", title: "고정 공개 글", published: true, pinned: true } });
    hidden = (await db.material.create({ data: { courseId: course.id, category: "document", title: "공개 전 비밀 글", bodyMd: "새면 안 되는 본문", published: false } })).id;
    foreign = (await db.material.create({ data: { courseId: otherCourse.id, category: "document", title: "다른 강좌의 글", published: true } })).id;
  } finally {
    await db.$disconnect();
  }

  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await settle(sp);

  // 영상자료가 기본 탭이다(ADR 0026). 비어 있으면 안내 문구가 나온다
  const tabs = sp.getByRole("navigation", { name: "자료 분류" });
  const videoTab = tabs.getByRole("link", { name: "영상자료" });
  const documentTab = tabs.getByRole("link", { name: "문서자료" });
  await sp.goto(`/courses/${course.id}/materials`);
  await expect(videoTab).toHaveAttribute("aria-current", "page");
  await expect(sp.getByText("아직 올라온 영상자료가 없습니다.")).toBeVisible();
  for (const tab of [videoTab, documentTab]) expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  // 키보드로 문서자료 탭을 고른다. 목록: 그 분류의 공개 글만, 고정 먼저
  await hydrated(sp);
  await documentTab.focus();
  await sp.keyboard.press("Enter");
  await sp.waitForURL(`**/courses/${course.id}/materials?tab=document`);
  await expect(documentTab).toHaveAttribute("aria-current", "page");
  await expect(sp.getByTestId("material-item")).toHaveCount(2);
  await expect(sp.getByTestId("material-item").first()).toContainText("고정 공개 글");
  await expect(sp.locator("main")).not.toContainText("공개 전 비밀 글");
  await expect(sp.locator("main")).not.toContainText("다른 강좌의 글");
  await expect(sp.getByRole("link", { name: "수업자료", exact: true })).toHaveAttribute("aria-current", "page"); // 사이드바 선택 표시

  // 탭은 주소에 남는다: 새로고침·뒤로 가기·글에서 목록으로 돌아오기
  await sp.reload();
  await expect(documentTab).toHaveAttribute("aria-current", "page");
  await sp.goBack();
  await expect(videoTab).toHaveAttribute("aria-current", "page");
  await sp.goForward();
  await expect(documentTab).toHaveAttribute("aria-current", "page");
  await sp.getByTestId("material-item").filter({ hasText: "일반 공개 글" }).click();
  await sp.waitForURL(`**/courses/${course.id}/materials/${shown}`);
  await sp.getByRole("link", { name: "수업자료 목록" }).click();
  await sp.waitForURL(`**/courses/${course.id}/materials?tab=document`);

  // 영상자료 탭에는 영상 글만 있고 비공개 영상 글은 없다. 모르는 탭 값은 기본 탭이다
  const videoDb = createTestDb();
  try {
    await videoDb.material.createMany({
      data: [
        { courseId: course.id, category: "video", title: "공개 영상 글", published: true },
        { courseId: course.id, category: "video", title: "공개 전 영상 글", published: false },
      ],
    });
  } finally {
    await videoDb.$disconnect();
  }
  await sp.goto(`/courses/${course.id}/materials?tab=audio`);
  await expect(videoTab).toHaveAttribute("aria-current", "page");
  await expect(sp.getByTestId("material-item")).toHaveCount(1);
  await expect(sp.getByTestId("material-item")).toContainText("공개 영상 글");
  await expect(sp.locator("main")).not.toContainText("공개 전 영상 글");

  // 공개 글은 열린다(첨부가 없어도)
  await sp.goto(`/courses/${course.id}/materials/${shown}`);
  await expect(sp.getByRole("heading", { name: "일반 공개 글", level: 1 })).toBeVisible();

  // 막히는 주소들: 403 + 같은 안내, 제목·본문이 새지 않는다
  for (const [name, id] of [["미공개", hidden], ["다른 강좌", foreign], ["없는 id", "00000000-0000-4000-8000-000000000000"], ["형식 오류", "not-a-uuid"]] as const) {
    const response = (await sp.goto(`/courses/${course.id}/materials/${id}`))!;
    expect(response.status(), name).toBe(403);
    await expect(sp.getByRole("heading", { name: "볼 수 없는 글입니다", level: 1 }), name).toBeVisible();
    await expect(sp.locator("body"), name).not.toContainText("공개 전 비밀 글");
    await expect(sp.locator("body"), name).not.toContainText("새면 안 되는 본문");
    await expect(sp.locator("body"), name).not.toContainText("다른 강좌의 글");
    // API도 같은 403
    const api = await sp.request.get(`/api/courses/${course.id}/materials/${id}`);
    expect(api.status(), `${name} API`).toBe(403);
  }
  // 다른 강좌의 강좌 주소로는 화면 가드가 로그인으로 보내고, 이미 로그인한 학생은 자기 강좌 홈으로 돌아온다(글은 보이지 않는다)
  await sp.goto(`/courses/${otherCourse.id}/materials/${foreign}`);
  await sp.waitForURL(`**/courses/${course.id}?notice=signed-in`);
  await expect(sp.locator("body")).not.toContainText("다른 강좌의 글");

  // 안내 화면의 링크로 목록으로 돌아간다
  await sp.goto(`/courses/${course.id}/materials/${hidden}`);
  await sp.getByRole("link", { name: "수업자료 목록으로" }).click();
  await sp.waitForURL(`**/courses/${course.id}/materials`);
  await login.close();

  // 로그인하지 않은 기기: 목록·글 모두 로그인 화면으로
  const guest = await newGuestContext(browser, baseURL!, testInfo);
  const gp = await guest.newPage();
  for (const path of [`/courses/${course.id}/materials`, `/courses/${course.id}/materials/${shown}`]) {
    await gp.goto(path);
    await gp.waitForURL(/\/login$/);
  }
  await guest.close();
});

test("빈 탭은 공개 글이 있는 다른 탭으로 가는 링크를 두고, 다른 탭에 비공개 글만 있으면 두지 않으며, 제목은 탭마다 다르다", async ({ browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  const db = createTestDb();
  try {
    const published = await db.material.create({ data: { courseId: course.id, category: "document", title: "문서 글", published: true } });
    await db.material.create({ data: { courseId: course.id, category: "video", title: "공개 전 영상 글", published: false } });

    const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
    expect(login.ok).toBe(true);
    const sp = login.page;
    await settle(sp);

    await sp.goto(`/courses/${course.id}/materials`);
    await expect(sp).toHaveTitle(/영상자료 - 수업자료/);
    const link = sp.getByRole("link", { name: "문서자료 1개 보기" });
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await link.click();
    await sp.waitForURL(`**/courses/${course.id}/materials?tab=document`);
    await expect(sp).toHaveTitle(/문서자료 - 수업자료/);
    await expect(sp.getByTestId("material-item")).toContainText("문서 글");

    // 비공개 글만 있는 탭은 세지 않는다
    await db.material.update({ where: { id: published.id }, data: { published: false } });
    for (const tab of ["video", "document"]) {
      await sp.goto(`/courses/${course.id}/materials?tab=${tab}`);
      await expect(sp.getByText(/아직 올라온 .*자료가 없습니다/)).toBeVisible();
      await expect(sp.getByRole("link", { name: /개 보기$/ })).toHaveCount(0);
    }
    await login.close();
  } finally {
    await db.$disconnect();
  }
});

test("교사 미리보기: 학생 화면과 같은 뷰어로 공개 전 글을 보고(pdf canvas·영상), 영상 이어보기는 하지 않으며, 다른 교사에게는 403이다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "미리볼 자료",
    bodyMd: "교사가 먼저 확인합니다.",
    published: false,
    attachments: [{ bytes: pdfWithPages(2), name: "미리보기.pdf" }, { url: `https://youtu.be/${YOUTUBE_ID}` }],
  });
  const external = await stubExternalHosts(page);
  const requested: string[] = [];
  page.on("request", (request) => requested.push(request.url()));
  const settled = await watchViolations(page);

  await page.goto(`/admin/courses/${course.id}/materials`);
  await page.getByRole("link", { name: "미리볼 자료 미리보기" }).click();
  await page.waitForURL(`**/admin/courses/${course.id}/materials/${material.id}`);
  await hydrated(page);
  await expect(page.getByRole("heading", { name: "미리볼 자료", level: 1 })).toBeVisible();
  await expect(page.getByText("아직 학생에게 공개되지 않은 글입니다")).toBeVisible();
  await expect(page.getByTestId("material-body")).toContainText("교사가 먼저 확인합니다.");
  const pdf = page.getByTestId("attachment-view").filter({ hasText: "미리보기.pdf" });
  await expect(pdf.locator('[data-testid="pdf-page"][data-page="1"]')).toHaveAttribute("data-rendered", "true");
  await expect(pdf.getByRole("toolbar")).toBeVisible(); // 같은 뷰어(쪽 이동·확대)
  expect(requested.some((url) => url.includes(`/api/admin/files/${material.files[0].id}`)), "교사 읽기 경로로 받는다").toBe(true);
  await expect(page.locator(`iframe[src^="${YOUTUBE_ORIGIN}/"]`)).toHaveAttribute("src", `${YOUTUBE_ORIGIN}/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1&playsinline=1`);
  // 이어보기를 하지 않는다: iframe에 인사를 보내지 않고 위치를 저장하지 않는다
  const ytFrame = await waitForFrame(page, YOUTUBE_ORIGIN);
  await page.waitForTimeout(2_500);
  expect(await received(ytFrame), "교사 미리보기는 영상 iframe에 메시지를 보내지 않는다").toEqual([]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("classroom.video.")))).toEqual([]);
  expect(external.scripts).toEqual([]);
  expect(await settled(), "securitypolicyviolation").toEqual([]);

  // 목록으로 돌아가는 링크
  await page.getByRole("link", { name: /자료 목록$/ }).click();
  await page.waitForURL(/\/materials$/);

  // 내 강좌에 없는 자료 id는 404 화면, 다른 교사에게는 403 화면(남의 강좌 주소)
  await page.goto(`/admin/courses/${course.id}/materials/00000000-0000-4000-8000-000000000000`);
  await expect(page.getByText("This page could not be found").or(page.getByText("찾을 수 없"))).toBeVisible();
  const other = await createTeacherAccount("active");
  const context = await newGuestContext(browser, baseURL!, testInfo);
  const otherPage = await context.newPage();
  await loginAsTeacher(otherPage, other);
  await otherPage.goto(`/admin/courses/${course.id}/materials/${material.id}`);
  await expect(otherPage.getByRole("heading", { name: "접근 권한이 없습니다" })).toBeVisible();
  await expect(otherPage.locator("body")).not.toContainText("미리볼 자료");
  await context.close();
});
