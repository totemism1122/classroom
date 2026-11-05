import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher, newGuestContext, tryStudentLogin } from "./support/admin";
import { hydrated, watchViolations } from "./support/csp-watch";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 학생 자료 화면과 뷰어 E2E (이슈 #50, ADR 0018·0019). iPad(WebKit 1024×768)·크롬북(Chromium 1366×768) 모두에서 돈다.
// 확인할 것: PDF.js가 첫 쪽을 canvas에 그린다, iframe 주소(nocookie·rel=0), 유튜브 IFrame API·Vimeo SDK가 CSP strict-dynamic 아래에서 로드되고 위반이 0이다,
// 이어보기(5초마다 저장 → 다시 열면 start), 미공개·타 강좌·없는 글 주소는 막힌다, 교사 미리보기가 같은 뷰어를 쓴다.
// 외부망 없이 돌린다: 유튜브·Vimeo·구글 문서는 Playwright route로 막고 같은 호스트의 가짜 응답을 준다. CSP는 요청을 보내기 전에 판정하므로
// 위반 여부는 진짜와 같게 나온다. 실제 재생은 실기기 관문(#57)에서 확인한다.

test.describe.configure({ timeout: 180_000 });

const YEAR = 2088;
const fixture = (name: string) => join(import.meta.dirname, "..", "fixtures", "files", name);
const YOUTUBE_ID = "dQw4w9WgXcQ";
const GDOC_PREVIEW = "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/preview";

/** 내용이 있는(검은 사각형) 쪽 n개짜리 pdf. xref 위치를 계산해 만든 올바른 파일이다. */
function pdfWithPages(count: number): Buffer {
  const objects: string[] = [];
  const kids = Array.from({ length: count }, (_, i) => `${3 + 2 * i} 0 R`).join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${count} >>`);
  for (let i = 0; i < count; i++) {
    const stream = "0 0 0 rg 20 20 160 240 re f";
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 280] /Contents ${4 + 2 * i} 0 R /Resources << >> >>`);
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

// ---- 가짜 외부 호스트 ----
// iframe_api 로더: 진짜처럼 위젯 스크립트를 <script>로 더 넣는다(strict-dynamic이 "허용된 스크립트가 만든 스크립트"를 따라 허용하는지가 핵심이다).
// 로더가 읽은 nonce(document.currentScript.nonce)를 남겨 "로더 <script>에 요청의 nonce가 붙었다"를 확인한다.
const YT_LOADER = `window.__ytLoader = { nonce: document.currentScript ? document.currentScript.nonce : null };
var s = document.createElement("script"); s.src = "https://www.youtube.com/s/player/stub/www-widgetapi.js"; document.head.appendChild(s);`;
const YT_WIDGET = `(function () {
  window.YT = {
    PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
    Player: function (target, options) {
      window.__ytPlayer = { host: options.host, tag: target.tagName, src: target.src };
      var self = this;
      this.getCurrentTime = function () { return window.__ytTime || 0; };
      this.getDuration = function () { return 600; };
      this.getPlayerState = function () { return window.__ytState === undefined ? 1 : window.__ytState; };
      setTimeout(function () { if (options.events && options.events.onReady) options.events.onReady({ target: self }); }, 0);
    },
  };
  if (window.onYouTubeIframeAPIReady) window.onYouTubeIframeAPIReady();
})();`;
const VIMEO_SDK = `window.__vimeoLoader = { nonce: document.currentScript ? document.currentScript.nonce : null };
window.__vimeoHandlers = {};
window.Vimeo = { Player: function (iframe) {
  window.__vimeoPlayer = { tag: iframe.tagName };
  this.on = function (name, callback) { window.__vimeoHandlers[name] = callback; };
  this.off = function () {};
} };`;

async function stubExternalHosts(page: Page): Promise<void> {
  const local = new Set(["localhost", "127.0.0.1"]);
  await page.route((url) => !local.has(url.hostname), (route) => route.abort()); // 먼저 등록: 뒤에 등록한 route가 우선한다
  const html = (route: Route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>stub</title>" });
  const js = (body: string) => (route: Route) => route.fulfill({ contentType: "text/javascript", body });
  await page.route("https://www.youtube-nocookie.com/**", html);
  await page.route("https://player.vimeo.com/video/**", html);
  await page.route("https://docs.google.com/**", html);
  await page.route("https://www.youtube.com/iframe_api", js(YT_LOADER));
  await page.route("https://www.youtube.com/s/player/**", js(YT_WIDGET));
  await page.route("https://player.vimeo.com/api/player.js", js(VIMEO_SDK));
}

// ---- 교사 API로 자료 만들기 ----
type Seeded = { id: string; files: { id: string; kind: string; title: string }[] };
type Attachment = { path: string; name: string } | { bytes: Buffer; name: string } | { url: string };

async function seedMaterial(request: APIRequestContext, origin: string, courseId: string, spec: { title: string; bodyMd?: string; published: boolean; attachments: Attachment[] }): Promise<Seeded> {
  const base = `/api/admin/courses/${courseId}/materials`;
  const headers = { origin };
  const created = await request.post(base, { data: { title: spec.title, bodyMd: spec.bodyMd ?? "", pinned: false, published: false }, headers });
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

const nonceOf = (csp: string | undefined) => /'nonce-([^']+)'/.exec(csp ?? "")?.[1];
const SANDBOXED = "sandbox; default-src 'none'";

test("학생: 본문·pdf(canvas)·변환 안내·hwp 안내·구글 문서·영상이 보이고, CSP 위반이 0이며 로더에 요청의 nonce가 붙는다", async ({ page, browser, baseURL }, testInfo) => {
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
  await stubExternalHosts(sp);
  const settled = await watchViolations(sp);

  // 목록 → 글
  await sp.goto(`/courses/${course.id}/materials`);
  await expect(sp.getByRole("heading", { name: "수업자료", level: 1 })).toBeVisible();
  await sp.getByTestId("material-item").filter({ hasText: "1단원 학습지" }).click();
  await sp.waitForURL(`**/courses/${course.id}/materials/${material.id}`);

  // 글을 직접 연다(nonce를 응답 헤더에서 읽으려고)
  const response = (await sp.goto(`/courses/${course.id}/materials/${material.id}`))!;
  expect(response.status()).toBe(200);
  const nonce = nonceOf(response.headers()["content-security-policy"]);
  expect(nonce, "문서 CSP의 nonce").toBeTruthy();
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
  const dark = await canvas.evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext("2d")!.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1);
    return data[0] < 40 && data[1] < 40 && data[2] < 40 && data[3] === 255;
  });
  expect(dark, "쪽 한가운데의 검은 사각형이 그려졌다").toBe(true);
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

  // iframe 주소: 서버가 정규화한 값 그대로(nocookie·rel=0, Vimeo player, 구글 문서 preview)
  const youtube = sp.locator('iframe[src^="https://www.youtube-nocookie.com/"]');
  await expect(youtube).toHaveCount(1);
  await expect(youtube).toHaveAttribute("src", `https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1`);
  await expect(sp.locator('iframe[src^="https://player.vimeo.com/"]')).toHaveAttribute("src", "https://player.vimeo.com/video/123456789?dnt=1");
  await expect(sp.getByTestId("gdoc-frame")).toHaveAttribute("src", GDOC_PREVIEW);

  // 유튜브 IFrame API·Vimeo SDK: strict-dynamic 아래에서 로드된다(로더 → 위젯 스크립트), 로더 <script>에 요청의 nonce, 플레이어는 이미 있는 nocookie iframe에 붙는다
  await sp.waitForFunction(() => Boolean((window as unknown as { __ytPlayer?: unknown }).__ytPlayer && (window as unknown as { __vimeoPlayer?: unknown }).__vimeoPlayer));
  const apis = await sp.evaluate(() => {
    const w = window as unknown as Record<string, { nonce?: string | null; host?: string; tag?: string; src?: string }>;
    return { yt: w.__ytLoader, ytPlayer: w.__ytPlayer, vimeo: w.__vimeoLoader, vimeoPlayer: w.__vimeoPlayer, ytGlobal: typeof (window as unknown as { YT?: unknown }).YT };
  });
  expect(apis.ytGlobal).toBe("object");
  expect(apis.yt.nonce, "유튜브 로더 <script>의 nonce").toBe(nonce);
  expect(apis.vimeo.nonce, "Vimeo SDK <script>의 nonce").toBe(nonce);
  expect(apis.ytPlayer).toMatchObject({ host: "https://www.youtube-nocookie.com", tag: "IFRAME" });
  expect(apis.ytPlayer.src).toContain("https://www.youtube-nocookie.com/embed/");
  expect(apis.vimeoPlayer.tag).toBe("IFRAME");

  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

test("이어보기: 재생 중 5초마다 이 기기에 저장하고, 다시 열면 그 위치에서 시작하며, 저장소가 막혀도 재생 화면은 그대로다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  const [student] = await addStudentsTo(course.id, [1]);
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "영상 자료",
    published: true,
    attachments: [{ url: `https://youtu.be/${YOUTUBE_ID}` }, { url: "https://vimeo.com/123456789" }],
  });
  const [youtubeFile, vimeoFile] = material.files;

  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;
  await stubExternalHosts(sp);
  const settled = await watchViolations(sp);
  const studentId = await createTestDbStudentId(course.id);
  const youtubeKey = `classroom.video.${studentId}.${youtubeFile.id}`;
  const vimeoKey = `classroom.video.${studentId}.${vimeoFile.id}`;
  const read = (key: string) => sp.evaluate((k) => localStorage.getItem(k), key);

  await sp.goto(`/courses/${course.id}/materials/${material.id}`);
  await hydrated(sp);
  await expect(sp.locator('iframe[src^="https://www.youtube-nocookie.com/"]')).toHaveAttribute("src", `https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1`); // 저장된 위치가 없으면 start 없음

  // 유튜브: 재생 중(상태 1)이면 5초 간격으로 현재 위치를 쓴다
  await sp.waitForFunction(() => Boolean((window as unknown as { __ytPlayer?: unknown }).__ytPlayer));
  await sp.evaluate(() => {
    (window as unknown as { __ytTime: number }).__ytTime = 42.8;
  });
  await expect.poll(() => read(youtubeKey), { timeout: 12_000, message: "유튜브 위치가 저장된다" }).toBe("42");
  // 일시정지 중에는 간격 저장이 쓰지 않는다
  await sp.evaluate(() => {
    const w = window as unknown as { __ytTime: number; __ytState: number };
    w.__ytState = 2;
    w.__ytTime = 99;
  });
  await sp.waitForTimeout(5_500);
  expect(await read(youtubeKey)).toBe("42");

  // Vimeo: timeupdate 이벤트마다가 아니라 5초 간격으로 쓴다(첫 이벤트는 바로 쓴다)
  await sp.waitForFunction(() => Boolean((window as unknown as { __vimeoPlayer?: unknown }).__vimeoPlayer));
  await sp.evaluate(() => (window as unknown as { __vimeoHandlers: Record<string, (d: unknown) => void> }).__vimeoHandlers.timeupdate({ seconds: 77.4, duration: 600 }));
  expect(await read(vimeoKey)).toBe("77");
  await sp.evaluate(() => (window as unknown as { __vimeoHandlers: Record<string, (d: unknown) => void> }).__vimeoHandlers.timeupdate({ seconds: 80, duration: 600 }));
  expect(await read(vimeoKey), "5초 안의 두 번째 이벤트는 쓰지 않는다").toBe("77");
  // 끝나면 지운다(끝 5초 안의 위치 저장은 tests/unit/video-resume.test.ts가 본다)
  await sp.evaluate(() => (window as unknown as { __vimeoHandlers: Record<string, (d: unknown) => void> }).__vimeoHandlers.ended({}));
  expect(await read(vimeoKey)).toBeNull();

  // 다시 열면 저장된 위치에서 시작한다(유튜브 start, 저장이 없는 Vimeo는 그대로)
  await sp.reload();
  await hydrated(sp);
  const url = new URL((await sp.locator('iframe[src^="https://www.youtube-nocookie.com/"]').getAttribute("src"))!);
  expect(url.origin + url.pathname).toBe(`https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}`);
  expect(url.searchParams.get("rel")).toBe("0");
  expect(url.searchParams.get("start")).toBe("42");
  await expect(sp.locator('iframe[src^="https://player.vimeo.com/"]')).toHaveAttribute("src", "https://player.vimeo.com/video/123456789?dnt=1");

  // 키는 학생 id와 첨부 id로 만든다: 이 기기에는 이 학생의 유튜브 위치 하나뿐이다
  const keys = await sp.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("classroom.video.")));
  expect(keys).toEqual([youtubeKey]);
  expect(await read(youtubeKey)).toBe("42");

  // 저장소 접근이 막혀도(사생활 보호 모드 등) 화면은 그대로 뜨고 오류가 없다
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
  await bp.goto(`/courses/${course.id}/materials/${material.id}`);
  await hydrated(bp);
  await expect(bp.locator('iframe[src^="https://www.youtube-nocookie.com/"]')).toHaveAttribute("src", `https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1`);
  expect(errors).toEqual([]);
  await blocked.close();

  expect(await settled(), "securitypolicyviolation").toEqual([]);
  await login.close();
});

async function createTestDbStudentId(courseId: string): Promise<string> {
  const db = createTestDb();
  try {
    return (await db.student.findFirstOrThrow({ where: { courseId }, select: { id: true } })).id;
  } finally {
    await db.$disconnect();
  }
}

test("학생 목록은 공개된 글만 고정 먼저 보여 주고, 미공개·다른 강좌·없는 글 주소는 모두 같은 403 화면이며, 로그인하지 않으면 로그인 화면으로 간다", async ({ browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const year = await ensureSchoolYear(YEAR);
  const course = await createCourseFor(teacher.id, year);
  const otherCourse = await createCourseFor(teacher.id, year);
  const [student] = await addStudentsTo(course.id, [1]);
  const db = createTestDb();
  let hidden: string, foreign: string, shown: string;
  try {
    shown = (await db.material.create({ data: { courseId: course.id, title: "일반 공개 글", published: true } })).id;
    await db.material.create({ data: { courseId: course.id, title: "고정 공개 글", published: true, pinned: true } });
    hidden = (await db.material.create({ data: { courseId: course.id, title: "공개 전 비밀 글", bodyMd: "새면 안 되는 본문", published: false } })).id;
    foreign = (await db.material.create({ data: { courseId: otherCourse.id, title: "다른 강좌의 글", published: true } })).id;
  } finally {
    await db.$disconnect();
  }

  const login = await tryStudentLogin(browser, baseURL!, student.code, testInfo);
  expect(login.ok).toBe(true);
  const sp = login.page;

  // 목록: 공개 글만, 고정 먼저
  await sp.goto(`/courses/${course.id}/materials`);
  await expect(sp.getByTestId("material-item")).toHaveCount(2);
  await expect(sp.getByTestId("material-item").first()).toContainText("고정 공개 글");
  await expect(sp.locator("main")).not.toContainText("공개 전 비밀 글");
  await expect(sp.locator("main")).not.toContainText("다른 강좌의 글");
  await expect(sp.getByRole("link", { name: "수업자료", exact: true })).toHaveAttribute("aria-current", "page"); // 사이드바 선택 표시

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

test("교사 미리보기: 학생 화면과 같은 뷰어로 공개 전 글을 보고(pdf canvas·영상), 영상 이어보기 스크립트는 불러오지 않으며, 다른 교사에게는 403이다", async ({ page, browser, baseURL }, testInfo) => {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(YEAR));
  await loginAsTeacher(page, teacher);
  const material = await seedMaterial(page.request, new URL(page.url()).origin, course.id, {
    title: "미리볼 자료",
    bodyMd: "교사가 먼저 확인합니다.",
    published: false,
    attachments: [{ bytes: pdfWithPages(2), name: "미리보기.pdf" }, { url: `https://youtu.be/${YOUTUBE_ID}` }],
  });
  await stubExternalHosts(page);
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
  expect(requested.some((url) => url.includes(`/api/admin/files/${material.files[0].id}`)), "교사 읽기 경로로 받는다").toBe(true);
  await expect(page.locator('iframe[src^="https://www.youtube-nocookie.com/"]')).toHaveAttribute("src", `https://www.youtube-nocookie.com/embed/${YOUTUBE_ID}?rel=0&enablejsapi=1`);
  expect(requested.filter((url) => url.includes("youtube.com/iframe_api") || url.includes("vimeo.com/api")), "교사 미리보기는 이어보기 스크립트를 부르지 않는다").toEqual([]);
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
