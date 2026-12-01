import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { createTestDb } from "../db/helpers";
import { loginAsTeacher } from "./support/admin";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear } from "./support/fixtures";

// 이슈 #54: 학생 연습문제 화면과 캡처 억제 계층, 열람 로그(ADR 0018 6절·이력 #54). 실제 proxy·CSP를 거친다.
// iPad(1024×768)와 크롬북(1366×768) 두 프로젝트 모두에서 돈다. 벽시계 시각의 값은 단언하지 않는다(서버 시각 시험은 클라이언트 시계를 10일 어긋나게 한 상대 비교).
// 로그인 직후 사이드바 링크를 미리 가져오는 도중에 goto로 이동하면 WebKit이 오류를 내므로(#73 리뷰) 하이드레이션·networkidle 뒤에 링크를 눌러 이동한다.

test.describe.configure({ timeout: 120_000 });

const IMAGE = { width: 64, height: 32, rgba: [200, 30, 40, 255] as const };
const WIDE = { width: 5000, height: 20 }; // 5000 > 4096: 긴 변을 4096으로 줄여 그린다(비율 유지: 4096×16)

/** 단색 RGBA PNG(그림이 canvas에 실제로 그려졌는지 픽셀로 확인하려는 것). */
function solidPng(width: number, height: number, rgba: readonly number[]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 비트 깊이
  header[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) Buffer.from(rgba).copy(row, 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

type Seed = { courseId: string; unitId: string; studentId: string; number: number; name: string; code: string; problemIds: string[] };

/**
 * 교사 API로 소단원·문항(그림 한 장, 수식, 해설 공개)을 만들고, 그 강좌의 학생 한 명을 DB에 넣는다. 문항 둘은 공개, 하나는 비공개.
 * 끝나면 쿠키를 지워 교사 세션을 버린다(같은 page로 학생이 로그인한다).
 */
async function seed(page: Page): Promise<Seed> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(2093));
  await loginAsTeacher(page, teacher);
  const origin = new URL(page.url()).origin;
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(path, { data, headers: { origin } });
    expect(res.status(), `${path}: ${await res.text()}`).toBeLessThan(300);
    return (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  const uploadImage = async (png: Buffer) => {
    const upload = await page.request.post(`/api/admin/courses/${course.id}/problem-images?name=${encodeURIComponent("그림.png")}`, {
      data: png,
      headers: { "content-type": "application/octet-stream", origin },
    });
    expect(upload.status(), await upload.text()).toBe(201);
    return ((await upload.json()) as { markdown: string }).markdown;
  };
  const markdown = await uploadImage(solidPng(IMAGE.width, IMAGE.height, IMAGE.rgba));
  const wideMarkdown = await uploadImage(solidPng(WIDE.width, WIDE.height, IMAGE.rgba)); // 긴 변이 4096을 넘는 그림

  const { unit } = await post(`/api/admin/courses/${course.id}/units`, { chapter: "1. 수와 식", section: "1-1", title: "다항식" });
  const patched = await page.request.patch(`/api/admin/courses/${course.id}/units/${unit.id}`, { data: { solutionVisibleLow: true }, headers: { origin } });
  expect(patched.status(), await patched.text()).toBe(200);
  const problems = `/api/admin/courses/${course.id}/units/${unit.id}/problems`;
  const first = await post(problems, { difficulty: "low", bodyMd: `첫 번째 문항 $x^2+1$\n\n${markdown}`, answerMd: "정답은 $\\frac{1}{2}$", solutionMd: "해설 풀이", published: true });
  const second = await post(problems, { difficulty: "low", bodyMd: `두 번째 문항\n\n${wideMarkdown}`, answerMd: "둘째 정답", solutionMd: "둘째 해설", published: true });
  await post(problems, { difficulty: "low", bodyMd: "비공개 문항", published: false });

  const [student] = await addStudentsTo(course.id, [7]);
  const db = createTestDb();
  try {
    const row = await db.student.findFirstOrThrow({ where: { courseId: course.id, number: student.number }, select: { id: true } });
    await page.context().clearCookies();
    return { courseId: course.id, unitId: unit.id, studentId: row.id, ...student, problemIds: [first.problem.id, second.problem.id] };
  } finally {
    await db.$disconnect();
  }
}

/** React가 문서에 hydration을 끝냈다. */
const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));

/** 학생으로 로그인하고 사이드바의 "연습문제" 링크를 눌러 문항 화면을 연다. */
async function openProblems(page: Page, seed: Seed): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(seed.code);
  await page.waitForURL(`**/courses/${seed.courseId}`);
  await hydrated(page);
  await page.waitForLoadState("networkidle");
  await page.locator("#app-sidebar").getByRole("link", { name: "연습문제" }).click(); // 강좌 홈 카드에도 같은 이름의 링크가 있다
  await page.waitForURL(`**/courses/${seed.courseId}/problems`);
  await expect(page.getByTestId("problem-surface")).toBeVisible();
}

/** securitypolicyviolation 이벤트와 CSP 콘솔 오류를 모은다. 이후의 이동부터 잡히므로 학생 로그인 전에 부른다. */
async function watchViolations(page: Page): Promise<() => Promise<string[]>> {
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
  return async () => {
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => 0);
    return found;
  };
}

test("문항 화면: DOM에는 현재 문항 하나, 그림은 canvas(img 없음), KaTeX 글꼴·CSP 위반 0, 확인으로 정답·해설", async ({ page }) => {
  const s = await seed(page);
  const violations = await watchViolations(page);
  const fontResponses: string[] = [];
  page.on("response", (response) => {
    if (/KaTeX_[^/]*\.woff2/.test(response.url()) && response.status() === 200) fontResponses.push(response.url());
  });
  await openProblems(page, s);

  await expect(page.getByRole("heading", { name: "연습문제" })).toBeVisible();
  await expect(page.getByLabel("소단원")).toHaveValue(s.unitId);
  await expect(page.getByRole("tab", { name: /하 \(2\)/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: /중 \(0\)/ })).toBeDisabled();
  await expect(page.locator("#app-sidebar").getByRole("link", { name: "연습문제" })).toHaveAttribute("aria-current", "page");

  // 터치 영역 44px
  for (const target of [page.getByLabel("소단원"), page.getByRole("tab", { name: /하 \(2\)/ }), page.getByRole("button", { name: "이전" }), page.getByRole("button", { name: "다음" }), page.getByRole("button", { name: "확인", exact: true })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }

  // DOM에는 문항이 하나만 있다(비공개 문항은 목록에도 없다).
  const body = page.getByTestId("problem-body");
  await expect(body).toHaveCount(1);
  await expect(page.getByTestId("problem-counter")).toHaveText("1 / 2");
  await expect(body).toContainText("첫 번째 문항");
  await expect(page.getByText("두 번째 문항")).toHaveCount(0);
  await expect(page.getByText("비공개 문항")).toHaveCount(0);

  // 문항 영역에 img가 없고 canvas가 있다. 그림은 실제로 그려진다.
  await expect(page.locator("main img")).toHaveCount(0);
  const canvas = body.locator("canvas");
  await expect(canvas).toHaveCount(1);
  await expect(canvas).toHaveAttribute("role", "img");
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => `${c.width}x${c.height}`)).toBe(`${IMAGE.width}x${IMAGE.height}`);
  const pixel = await canvas.evaluate((c: HTMLCanvasElement) => Array.from(c.getContext("2d")!.getImageData(10, 10, 1, 1).data));
  expect(pixel).toEqual([...IMAGE.rgba]);

  // 수식(KaTeX)과 그 글꼴: 글꼴 파일이 같은 출처에서 로드되고(font-src 'self'), 빌드된 CSS에 data: 글꼴이 없다.
  await expect(body.locator(".katex")).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => [...document.fonts].filter((font) => font.family.includes("KaTeX") && font.status === "loaded").length))
    .toBeGreaterThan(0);
  expect(fontResponses.length).toBeGreaterThan(0);
  const css = await page.evaluate(async () => {
    const hrefs = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((link) => link.href);
    return Promise.all(hrefs.map(async (href) => (await fetch(href)).text()));
  });
  expect(css.join("\n")).toContain("KaTeX_Main");
  expect(css.join("\n")).not.toMatch(/url\(\s*["']?data:/i);

  // "확인": 정답과(해설이 공개된 난이도라) 해설이 나온다.
  await expect(page.getByTestId("problem-answer")).toHaveCount(0);
  await page.getByRole("button", { name: "확인", exact: true }).click();
  const answer = page.getByTestId("problem-answer");
  await expect(answer).toContainText("정답은");
  await expect(answer.locator(".katex")).toHaveCount(1);
  await expect(answer.getByRole("heading", { name: "해설" })).toBeVisible();
  await expect(answer).toContainText("해설 풀이");
  await expect(answer.locator("img")).toHaveCount(0);

  // 다음 문항: 앞 문항은 DOM에서 사라지고 새 문항만 남는다(정답은 문항마다 따로).
  await page.getByRole("button", { name: "다음" }).click();
  await expect(body).toHaveCount(1);
  await expect(body).toContainText("두 번째 문항");
  await expect(page.getByText("첫 번째 문항")).toHaveCount(0);
  // 큰 그림은 긴 변 4096으로 줄여 그려진다(iPad canvas 면적 상한). 그림이 실제로 그려졌는지 픽셀도 본다.
  const wide = body.locator("canvas");
  await expect(wide).toHaveCount(1);
  await expect.poll(() => wide.evaluate((c: HTMLCanvasElement) => `${c.width}x${c.height}`)).toBe("4096x16");
  expect(await wide.evaluate((c: HTMLCanvasElement) => Array.from(c.getContext("2d")!.getImageData(100, 8, 1, 1).data))).toEqual([...IMAGE.rgba]);
  await expect(page.getByTestId("problem-counter")).toHaveText("2 / 2");
  await expect(page.getByRole("button", { name: "다음" })).toBeDisabled();
  await expect(page.getByTestId("problem-answer")).toHaveCount(0);
  await page.getByRole("button", { name: "이전" }).click();
  await expect(body).toContainText("첫 번째 문항");
  await expect(page.getByTestId("problem-answer")).toBeVisible(); // 이미 확인한 문항의 정답은 그대로

  expect(await violations()).toEqual([]);
});

test("복사·잘라내기·메뉴·끌기·선택·Ctrl+C·P·S를 막고, 탭을 떠나거나 창이 비활성이면 흐리게 하며, 인쇄하면 내용이 숨는다", async ({ page }) => {
  const s = await seed(page);
  await openProblems(page, s);
  const surface = page.getByTestId("problem-surface");
  const content = page.getByTestId("problem-content");

  // 이벤트의 기본 동작이 취소된다(문항 본문에서 일어난 것으로).
  const canceled = await page.evaluate(() => {
    const target = document.querySelector('[data-testid="problem-body"]')!;
    const fire = (event: Event) => {
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const plain = Object.fromEntries(["copy", "cut", "contextmenu", "dragstart", "selectstart"].map((name) => [name, fire(new Event(name, { bubbles: true, cancelable: true }))]));
    const key = (init: KeyboardEventInit) => fire(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    return {
      ...plain,
      ctrlC: key({ key: "c", ctrlKey: true }),
      ctrlP: key({ key: "P", ctrlKey: true }),
      ctrlS: key({ key: "s", ctrlKey: true }),
      metaC: key({ key: "c", metaKey: true }),
      plainC: key({ key: "c" }), // 막는 것은 Ctrl/⌘ 조합뿐이다
    };
  });
  expect(canceled).toEqual({ copy: true, cut: true, contextmenu: true, dragstart: true, selectstart: true, ctrlC: true, ctrlP: true, ctrlS: true, metaC: true, plainC: false });

  // 입력 칸(input·textarea·contenteditable)에서 일어난 것은 막지 않는다(3단계 AI 질답 입력칸 대비).
  const inEditable = await page.evaluate(() => {
    const result: Record<string, boolean> = {};
    for (const tag of ["input", "textarea"]) {
      const field = document.body.appendChild(document.createElement(tag));
      const copy = new Event("copy", { bubbles: true, cancelable: true });
      field.dispatchEvent(copy);
      const key = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "c", ctrlKey: true });
      field.dispatchEvent(key);
      result[tag] = copy.defaultPrevented || key.defaultPrevented;
      field.remove();
    }
    const editable = document.body.appendChild(document.createElement("div"));
    editable.contentEditable = "true";
    const select = new Event("selectstart", { bubbles: true, cancelable: true });
    editable.dispatchEvent(select);
    result.contenteditable = select.defaultPrevented;
    editable.remove();
    return result;
  });
  expect(inEditable).toEqual({ input: false, textarea: false, contenteditable: false });

  // 선택·길게 눌러 복사 방지 CSS
  const css = await surface.evaluate((el) => {
    const style = getComputedStyle(el);
    return { select: style.getPropertyValue("user-select") || style.getPropertyValue("-webkit-user-select"), callout: style.getPropertyValue("-webkit-touch-callout") };
  });
  expect(css.select).toBe("none");
  if (css.callout !== "") expect(css.callout).toBe("none"); // WebKit만 이 속성을 안다

  // 숨겨지거나 비활성이 되면 그 자리에서 곧바로 흐려지고(이벤트를 보낸 같은 틱에 DOM이 바뀐다: 백그라운드로 가며 스크립트가 멈추기 전에 반영해야 한다),
  // 돌아와도 잠시(복귀 유지 시간) 흐림이 남았다가 풀린다(이슈 #85: 돌아온 순간 곧바로 풀리면 사용자는 흐림을 보지 못한다).
  // 이벤트를 보낸 같은 evaluate 안에서 data-obscured와 computed filter를 함께 읽으므로 러너가 멈춰도 유지 시간 안의 값이다.
  // 풀림만 기다리는 단언(설정 기본 timeout)을 쓴다.
  await expect(surface).toHaveAttribute("data-obscured", "false");
  await expect(content).not.toHaveCSS("filter", /blur/);
  type Fire = "hidden" | "visible" | "pagehide" | "pageshow" | "blur" | "focus";
  const fire = (kind: Fire) =>
    page.evaluate((name) => {
      if (name === "hidden" || name === "visible") {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => name });
        document.dispatchEvent(new Event("visibilitychange"));
      } else {
        window.dispatchEvent(new Event(name));
      }
      const surfaceEl = document.querySelector('[data-testid="problem-surface"]');
      const contentEl = document.querySelector('[data-testid="problem-content"]');
      return { obscured: surfaceEl?.getAttribute("data-obscured"), blurred: contentEl ? /blur/.test(getComputedStyle(contentEl).filter) : null };
    }, kind);
  const BLURRED = { obscured: "true", blurred: true };
  const expectReleased = async () => {
    await expect(surface).toHaveAttribute("data-obscured", "false");
    await expect(content).not.toHaveCSS("filter", /blur/);
  };

  // visibilitychange: 숨김 → 즉시 흐림, 복귀 직후에도 흐림, 유지 시간 뒤 풀림
  expect(await fire("hidden")).toEqual(BLURRED);
  expect(await fire("visible")).toEqual(BLURRED);
  await expectReleased();

  // 유지 중 다시 숨겨지면 계속 흐리고, 다시 돌아오면 그때부터 다시 유지한 뒤 풀린다.
  expect(await fire("hidden")).toEqual(BLURRED);
  expect(await fire("visible")).toEqual(BLURRED);
  expect(await fire("hidden")).toEqual(BLURRED);
  expect(await fire("visible")).toEqual(BLURRED);
  await expectReleased();

  // 유지 시간과 타이머 취소: 첫 복귀의 타이머가 남아 있으면 두 번째 복귀 뒤 400ms쯤에 풀린다.
  // 마지막 복귀부터 풀릴 때까지의 시간이 유지 시간 이상이어야 한다(하한 단언이라 부하로 거짓 실패하지 않는다).
  const heldMs = await page.evaluate(async () => {
    const surfaceEl = document.querySelector('[data-testid="problem-surface"]')!;
    const setVisibility = (value: string) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    setVisibility("hidden");
    setVisibility("visible");
    await new Promise((resolve) => setTimeout(resolve, 600));
    setVisibility("hidden");
    setVisibility("visible");
    const returnedAt = performance.now();
    return await new Promise<number>((resolve) => {
      const check = () => {
        if (surfaceEl.getAttribute("data-obscured") !== "false") return;
        observer.disconnect();
        resolve(performance.now() - returnedAt);
      };
      const observer = new MutationObserver(check);
      observer.observe(surfaceEl, { attributes: true });
      check();
    });
  });
  expect(heldMs).toBeGreaterThanOrEqual(950);

  // pagehide(iOS가 visibilitychange를 놓치는 경우)도 숨김, pageshow는 복귀로 본다.
  expect(await fire("pagehide")).toEqual(BLURRED);
  expect(await fire("pageshow")).toEqual(BLURRED);
  await expectReleased();

  // 창이 비활성(blur)이어도 흐려지고, 다시 활성(focus)이 되어도 유지 시간 동안은 흐리다.
  expect(await fire("blur")).toEqual(BLURRED);
  expect(await fire("focus")).toEqual(BLURRED);
  await expectReleased();

  // focus가 오지 않는 복귀(주소창 blur 뒤 bfcache 복원, iOS가 복귀 때 focus를 생략): 돌아왔을 때 문서에 초점이 있으면 focus로 본다.
  // 실제 bfcache 복원은 E2E에서 재현되지 않으므로 blur·숨김·보임 이벤트로 같은 상태를 만든다.
  expect(await fire("blur")).toEqual(BLURRED);
  expect(await fire("hidden")).toEqual(BLURRED);
  expect(await fire("visible")).toEqual(BLURRED);
  await expectReleased();

  // 인쇄 미디어: 문항 면과 화면 전체가 숨는다(빈 페이지).
  await expect(surface).toBeVisible();
  await page.emulateMedia({ media: "print" });
  await expect(surface).toBeHidden();
  await expect(page.getByTestId("problem-body")).toBeHidden();
  await expect(page.getByRole("heading", { name: "연습문제" })).toBeHidden();
  await page.emulateMedia({ media: "screen" });
  await expect(surface).toBeVisible();
});

test("워터마크: 내 번호·이름·서울 시각 문구, 10%·pointer-events none, 지우면 되살아나고, 시각은 서버 시각이다", async ({ page }) => {
  const s = await seed(page);
  // 클라이언트 시계를 10일 앞당긴다. 워터마크가 클라이언트 시계를 그대로 믿으면 날짜가 10일 어긋난다.
  await page.addInitScript(() => {
    const shift = 10 * 24 * 3600_000;
    const Original = Date;
    window.Date = new Proxy(Original, {
      construct: (target, args: unknown[]) => (args.length === 0 ? new target(target.now() + shift) : new (target as new (...a: unknown[]) => Date)(...args)),
      apply: (target) => new target(target.now() + shift).toString(),
      get: (target, prop, receiver) => (prop === "now" ? () => target.now() + shift : Reflect.get(target, prop, receiver)),
    });
  });
  await openProblems(page, s);

  const slot = page.getByTestId("watermark");
  const layer = slot.locator("div").first();
  await expect(slot.locator("span").first()).toBeVisible();
  const text = (await slot.locator("span").first().textContent())!;
  expect(text).toMatch(new RegExp(`^${String(s.number).padStart(2, "0")} ${s.name} \\d{2}-\\d{2} \\d{2}:\\d{2}$`));
  expect(await slot.locator("span").count()).toBeGreaterThan(20); // 대각선으로 반복
  await expect(layer).toHaveCSS("opacity", "0.1");
  await expect(slot).toHaveCSS("pointer-events", "none");
  await expect(slot).toHaveAttribute("translate", "no");
  expect(await layer.evaluate((el) => getComputedStyle(el).rotate)).toBe("-30deg"); // 대각선(Tailwind는 rotate 속성을 쓴다)

  // 서버 시각: 문구의 날짜가 서울의 오늘(전후 하루)이다. 시계를 믿으면 10일 뒤가 된다.
  const [, month, day] = /(\d{2})-(\d{2}) \d{2}:\d{2}$/.exec(text)!.map(Number);
  const todaySeoul = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date()); // YYYY-MM-DD
  const [year, todayMonth, todayDay] = todaySeoul.split("-").map(Number);
  let diffDays = (Date.UTC(year, month - 1, day) - Date.UTC(year, todayMonth - 1, todayDay)) / 86_400_000;
  if (diffDays > 200) diffDays -= 365; // 해가 바뀌는 때
  if (diffDays < -200) diffDays += 365;
  expect(Math.abs(diffDays), "워터마크 날짜가 서울의 오늘과 하루 넘게 다르다(클라이언트 시계를 믿었다)").toBeLessThanOrEqual(1);

  // 지우거나 고치면 되살아난다: 안을 비우기, 스타일 덮기, 슬롯 자체 떼기.
  await slot.evaluate((el) => el.replaceChildren());
  await expect(slot.locator("span").first()).toBeVisible();
  await slot.evaluate((el) => el.setAttribute("style", "display: none"));
  await expect(slot).not.toHaveAttribute("style", /.+/);
  await expect(slot.locator("span").first()).toBeVisible();
  await slot.evaluate((el) => el.remove());
  await expect(page.getByTestId("watermark").locator("span").first()).toBeVisible();
  expect(await page.getByTestId("watermark").evaluate((el) => el.isConnected)).toBe(true);
  expect(await page.getByTestId("watermark").evaluate((el) => el.parentElement?.getAttribute("data-testid"))).toBe("problem-surface");
});

test("열람 로그: 문항을 바꾸거나 화면을 떠나면 내 열람 기록이 한 번씩 남는다", async ({ page }) => {
  const s = await seed(page);
  await openProblems(page, s);
  await expect(page.getByTestId("problem-body")).toContainText("첫 번째 문항");

  const db = createTestDb();
  try {
    const rowsOf = (problemId: string) => db.problemView.findMany({ where: { studentId: s.studentId, problemId } });

    // 다음 문항으로 가면 앞 문항의 체류가 keepalive 요청으로 간다.
    await page.getByRole("button", { name: "다음" }).click();
    await expect.poll(async () => (await rowsOf(s.problemIds[0])).length).toBe(1);
    const [first] = await rowsOf(s.problemIds[0]);
    expect(first.dwellMs).toBeGreaterThanOrEqual(0);
    expect(first.dwellMs).toBeLessThanOrEqual(1_800_000);

    // 화면을 떠나면(링크 이동) 보고 있던 문항의 기록이 남는다.
    await expect(page.getByTestId("problem-body")).toContainText("두 번째 문항");
    await page.getByRole("link", { name: "강좌 홈" }).click();
    await page.waitForURL(`**/courses/${s.courseId}`);
    await expect.poll(async () => (await rowsOf(s.problemIds[1])).length).toBe(1);

    // 화면을 떠나면 차단도 풀린다(문항 화면이 걸어 둔 document 이벤트가 남지 않는다).
    await hydrated(page);
    const afterLeaving = await page.evaluate(() => {
      const copy = new Event("copy", { bubbles: true, cancelable: true });
      const menu = new Event("contextmenu", { bubbles: true, cancelable: true });
      const key = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "c", ctrlKey: true });
      document.body.dispatchEvent(copy);
      document.body.dispatchEvent(menu);
      document.body.dispatchEvent(key);
      return [copy.defaultPrevented, menu.defaultPrevented, key.defaultPrevented];
    });
    expect(afterLeaving).toEqual([false, false, false]);

    // 기록은 모두 내 것이다.
    const all = await db.problemView.findMany({ where: { problem: { unit: { courseId: s.courseId } } } });
    expect(all.length).toBe(2);
    expect(all.every((row) => row.studentId === s.studentId)).toBe(true);
  } finally {
    await db.$disconnect();
  }
});
