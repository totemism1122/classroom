import { expect, type Page, type Route } from "@playwright/test";
import { PANE_FOLD_KEY } from "@/components/sheets/pane-fold";
import { toDateColumn, toTimeColumn, today, weekday } from "@/lib/time";
import { createTestDb } from "../../db/helpers";
import { addStudentsTo, createCourseFor, createTeacherAccount, ensureSchoolYear, type TestTeacher } from "./fixtures";

// 학생 그리드 시험(이슈 108)의 데이터 준비: 교사·강좌·게시된 템플릿 두 개(수행평가 고정 행, 포트폴리오 가변 행)와 학생.
// 템플릿은 DB에 직접 넣는다(학생 화면이 읽는 것은 게시된 템플릿뿐이다). 학생 입력은 실제 화면·API를 거친다.

const YEAR = 2088;

export const ASSESSMENT_TITLE = "과학 탐구 보고서";
export const PORTFOLIO_TITLE = "독서 기록";

const assessmentSchema = {
  version: 1,
  mode: "assessment",
  layout: "rows",
  rowMode: "fixed",
  rowCount: 2,
  columns: [
    { key: "name", label: "이름", type: "text", required: true },
    { key: "memo", label: "소감", type: "long_text" },
    { key: "score", label: "점수", type: "number", min: 0, max: 100 },
    { key: "day", label: "날짜", type: "date" },
    { key: "grade", label: "등급", type: "select", options: ["상", "중", "하"] },
    { key: "done", label: "확인", type: "checkbox" },
    { key: "photo", label: "사진", type: "image" },
    { key: "ref", label: "문항", type: "problem_ref" },
    { key: "secret", label: "교사 의견", type: "text", teacherOnly: true },
  ],
};

const portfolioSchema = {
  version: 1,
  mode: "portfolio",
  layout: "rows",
  rowMode: "growable",
  columns: [
    { key: "book", label: "책 제목", type: "text" },
    { key: "day", label: "읽은 날", type: "date" },
  ],
};

export type SheetSeed = {
  teacher: TestTeacher;
  courseId: string;
  assessmentId: string;
  portfolioId: string;
  students: { id: string; number: number; name: string; code: string }[];
};

/** 학생 `count`명이 있는 강좌와 게시된 템플릿 둘. */
export async function seedSheetCourse(count = 1, year = YEAR): Promise<SheetSeed> {
  const teacher = await createTeacherAccount("active");
  const course = await createCourseFor(teacher.id, await ensureSchoolYear(year));
  const made = await addStudentsTo(course.id, Array.from({ length: count }, (_, i) => i + 1));
  const db = createTestDb();
  try {
    const assessment = await db.sheetTemplate.create({ data: { courseId: course.id, title: ASSESSMENT_TITLE, mode: "assessment", schemaJson: assessmentSchema, published: true } });
    const portfolio = await db.sheetTemplate.create({ data: { courseId: course.id, title: PORTFOLIO_TITLE, mode: "portfolio", schemaJson: portfolioSchema, published: true } });
    const rows = await db.student.findMany({ where: { courseId: course.id }, select: { id: true, number: true } });
    return {
      teacher,
      courseId: course.id,
      assessmentId: assessment.id,
      portfolioId: portfolio.id,
      students: made.map((m) => ({ ...m, id: rows.find((r) => r.number === m.number)!.id })),
    };
  } finally {
    await db.$disconnect();
  }
}

/** React가 문서에 hydration을 끝냈다. */
export const hydrated = (page: Page) => page.waitForFunction(() => Object.keys(document).some((k) => k.startsWith("__reactContainer")));

/** `act`로 옮긴 화면이 문서를 새로 읽을 때까지 기다린다. 읽히기 전의 문서에 대고 다음 일을 하면 새로 읽기와 겹친다. */
export async function expectNewDocument(page: Page, act: () => Promise<unknown>): Promise<void> {
  await page.evaluate(() => ((window as unknown as { __before?: boolean }).__before = true));
  await act();
  await page.waitForFunction(() => !(window as unknown as { __before?: boolean }).__before).catch((cause: unknown) => {
    throw new Error("로그인 화면을 새로 읽지 않았다", { cause });
  });
}

/**
 * 로그인 화면을 새로 읽는 문서 요청만 인터넷 끊김으로 실패시키고 `move`로 옮긴다(이슈 302).
 * Chromium은 브라우저 오류 화면이 되어 앞 화면이 없다. WebKit은 앞 문서가 남으므로, 잠긴 채 안내가 뜨고 `online`에서 다시 읽는지 본다.
 */
export async function expectFailedReloadHandled(page: Page, browserName: string, path: string, move: () => Promise<unknown>, expectLocked: () => Promise<unknown>): Promise<void> {
  let failed = false;
  await page.route(`**${path}`, async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    failed = true;
    await route.abort("internetdisconnected");
  });
  await page.evaluate(() => ((window as unknown as { __before?: boolean }).__before = true));
  await move();
  await expect.poll(() => failed, { message: "로그인 화면을 새로 읽지 않았다" }).toBe(true);
  if (browserName === "chromium") {
    await expect.poll(() => page.url()).toContain("chrome-error:");
    return;
  }
  await expect(page.getByText("화면을 새로 읽는 중입니다. 계속되면 새로 고침해 주세요.")).toBeVisible();
  await expectLocked();
  await page.unroute(`**${path}`);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForFunction(() => !(window as unknown as { __before?: boolean }).__before);
}

/**
 * 개별 코드로 로그인해 강좌 홈까지 간다.
 * 시트·제출 시험은 표에서 쓰는 것과 긴 글 창을 잰다: 「표만 보기」로 둔 기기로 시작한다(ADR 0040 「시험」). 쓰기 칸을 재는 시험은 `writePane`을 준다.
 */
export async function loginStudent(page: Page, code: string, courseId: string, { writePane = false } = {}): Promise<void> {
  if (!writePane) {
    await page.addInitScript((key) => {
      try {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, "1");
      } catch {
        // 저장소를 막고 재는 시험
      }
    }, PANE_FOLD_KEY);
  }
  await page.goto("/login");
  await page.getByLabel("개별 코드").fill(code); // 8자가 되면 자동 제출된다
  await page.waitForURL(`**/courses/${courseId}`);
  await hydrated(page);
}

/** 그리드 화면을 연다(주소로 직접). 입력창이 켜질 때(하이드레이션·저장기 준비)까지 기다린다. */
export async function openGrid(page: Page, courseId: string, mode: "assessment" | "portfolio", templateId: string): Promise<void> {
  await page.goto(`/courses/${courseId}/${mode}/${templateId}`);
  await expect(page.getByTestId("save-status")).toBeVisible();
  await expect(page.getByRole("button", { name: /^(제출|행 추가)$/ })).toBeEnabled(); // 하이드레이션과 저장기 준비가 끝나야 켜진다
}

/** 메뉴의 「수행평가」로 옮겨 표를 연다. 홈의 「지금 할 것」에도 같은 이름의 링크가 있어 목록의 것만 고른다(홈의 링크를 누르는 사이 화면이 바뀌면 click이 나지 않는다, 이슈 349). */
export async function openAssessmentFromMenu(page: Page): Promise<void> {
  await page.getByRole("navigation", { name: "주 메뉴" }).getByRole("link", { name: "수행평가" }).click();
  await page.getByTestId("sheet-item").filter({ hasText: ASSESSMENT_TITLE }).click();
}

export const saveState = (page: Page) => page.getByTestId("save-status");

/** 저장됨이 될 때까지 기다린다(자동 저장은 2초 디바운스). */
export const expectSaved = (page: Page) => expect(saveState(page)).toHaveAttribute("data-state", "saved", { timeout: 20_000 });

/** 이 기기의 오프라인 보관소(IndexedDB)에 있는 보관 행의 `학생/템플릿` 목록(행마다 하나, 뒤의 저장기 id는 뗀다). */
export function pendingKeys(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("classroom-sheets", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("pending", { keyPath: "key" }); // 아직 없으면 빈 보관소
        open.onsuccess = () => {
          const req = open.result.transaction("pending").objectStore("pending").getAllKeys();
          req.onsuccess = () => {
            open.result.close();
            resolve((req.result as string[]).map((key) => key.split("/").slice(0, 2).join("/")));
          };
          req.onerror = () => reject(req.error);
        };
        open.onerror = () => reject(open.error);
      }),
  );
}

/** 이 기기의 보관분 전체를 JSON 문자열로(개인정보가 들어 있지 않은지 확인하는 시험용). */
export function pendingDump(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const open = indexedDB.open("classroom-sheets", 1);
        open.onsuccess = () => {
          const req = open.result.transaction("pending").objectStore("pending").getAll();
          req.onsuccess = () => {
            open.result.close();
            resolve(JSON.stringify(req.result));
          };
          req.onerror = () => reject(req.error);
        };
        open.onerror = () => reject(open.error);
      }),
  );
}

/** DB에서 학생의 엔트리를 읽는다(시험의 정답 확인용). */
export async function readEntry(templateId: string, studentId: string) {
  const db = createTestDb();
  try {
    return await db.sheetEntry.findFirst({ where: { templateId, studentId }, select: { id: true, version: true, status: true, dataJson: true } });
  } finally {
    await db.$disconnect();
  }
}

/** 엔트리에 붙은 학생 첨부 행(이슈 109 시험의 정답 확인용). */
export async function readAttachments(entryId: string) {
  const db = createTestDb();
  try {
    return await db.entryAttachment.findMany({ where: { entryId }, select: { id: true, columnKey: true, rowId: true, mime: true, size: true, originalName: true }, orderBy: { createdAt: "asc" } });
  } finally {
    await db.$disconnect();
  }
}

/** 템플릿을 DB에서 바꾼다(게시 취소, 열 삭제 = 교사가 템플릿을 고친 것). 열을 지우면 문서와 열의 version을 함께 올린다. */
export async function setTemplate(templateId: string, change: { published?: boolean; dropColumn?: string; addColumn?: { key: string; label: string; type: "text" }; columnRules?: { key: string; min?: number; max?: number }; rowCount?: number }): Promise<void> {
  const db = createTestDb();
  try {
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: templateId } });
    const schema = row.schemaJson as { version: number; columns: { key: string }[] };
    const data: { published?: boolean; schemaJson?: object; version?: number } = {};
    if (change.published !== undefined) data.published = change.published;
    if (change.dropColumn || change.addColumn || change.columnRules || change.rowCount) {
      data.version = row.version + 1;
      const columns = schema.columns.filter((c) => c.key !== change.dropColumn).map((c) => (c.key === change.columnRules?.key ? { ...c, ...change.columnRules } : c));
      if (change.addColumn) columns.push({ ...change.addColumn });
      data.schemaJson = { ...schema, version: row.version + 1, columns, ...(change.rowCount && { rowCount: change.rowCount }) };
    }
    await db.sheetTemplate.update({ where: { id: templateId }, data });
  } finally {
    await db.$disconnect();
  }
}

/** 템플릿 문서를 DB에서 직접 고친다(화면을 열기 전에: 행 수·열·지정 문항). */
export async function editSchema(templateId: string, edit: (schema: { rowCount: number; columns: Record<string, unknown>[] }) => void): Promise<void> {
  const db = createTestDb();
  try {
    const row = await db.sheetTemplate.findUniqueOrThrow({ where: { id: templateId } });
    const schema = row.schemaJson as unknown as { rowCount: number; columns: Record<string, unknown>[] };
    edit(schema);
    await db.sheetTemplate.update({ where: { id: templateId }, data: { schemaJson: schema as object } });
  } finally {
    await db.$disconnect();
  }
}

/** 오늘 이 강좌의 탭을 닫는다: 오늘 날짜의 access_overrides `closed`(시간표 판정과 같은 표, ADR 0024). 시험 시각과 무관하게 닫힌다. */
export async function closeTabToday(courseId: string, tab: "materials" | "problems" | "assessment" | "portfolio", at: Date = new Date()): Promise<void> {
  const db = createTestDb();
  try {
    await db.accessOverride.create({ data: { courseId, tab, onDate: toDateColumn(today(at)), mode: "closed" } });
  } finally {
    await db.$disconnect();
  }
}

/** 오늘 override `closed`를 지운다(closeTabToday의 반대: 다시 열린다). */
export async function reopenTabToday(courseId: string, tab: "assessment" | "portfolio", at: Date = new Date()): Promise<void> {
  const db = createTestDb();
  try {
    await db.accessOverride.deleteMany({ where: { courseId, tab, onDate: toDateColumn(today(at)) } });
  } finally {
    await db.$disconnect();
  }
}

/**
 * 이 탭에 시간표를 둬서 지금은 닫아 둔다: 내일 요일의 09:00~10:00 구간 하나(오늘 요일 구간이 없으므로 닫힘).
 * `at`은 서버의 지금이다(시계 앱은 `serverClockNow(info)`, 기본 앱은 실제 시각). 열리는 순간은 `openTabForSeconds`(manual_opens의 끝 시각이 초 단위라 경계를 정밀하게 정한다)로 만든다.
 */
export async function giveClosedTimetable(courseId: string, tab: "assessment" | "portfolio", at: Date = new Date()): Promise<void> {
  const db = createTestDb();
  try {
    await db.accessWindow.create({ data: { courseId, tab, weekday: (weekday(at) + 1) % 7, startTime: toTimeColumn(9 * 3600), endTime: toTimeColumn(10 * 3600) } });
  } finally {
    await db.$disconnect();
  }
}

/** 이 탭을 `at`(서버의 지금)부터 `seconds`초 동안 연다(교사의 "지금 열기"와 같은 manual_opens 행. 끝 시각을 초 단위로 정해 종료 경계를 시험한다). */
export async function openTabForSeconds(courseId: string, tab: "assessment" | "portfolio", seconds: number, at: Date = new Date()): Promise<void> {
  const db = createTestDb();
  const untilAt = new Date(at.getTime() + seconds * 1000);
  try {
    await db.manualOpen.upsert({ where: { courseId_tab: { courseId, tab } }, create: { courseId, tab, untilAt }, update: { untilAt } });
  } finally {
    await db.$disconnect();
  }
}

export type ProblemSeed = { unitId: string; lowId: string; midId: string; hiddenId: string };

/**
 * 강좌에 소단원 하나와 문항 셋을 DB에 넣는다(이슈 110 시험). 하 난이도는 해설 공개, 중 난이도는 해설 비공개이고, 하 난이도에 비공개 문항이 하나 더 있다.
 * HTML은 저장해 두지 않았으므로(render_version 0) 처음 읽을 때 서버가 렌더한다.
 */
export async function seedProblems(courseId: string): Promise<ProblemSeed> {
  const db = createTestDb();
  try {
    const unit = await db.unit.create({ data: { courseId, chapter: "1. 수와 식", section: "1-1", title: "다항식", sort: 1, solutionVisibleLow: true, solutionVisibleMid: false } });
    const make = (difficulty: "low" | "mid", sort: number, published: boolean, bodyMd: string, answerMd: string, solutionMd: string) =>
      db.problem.create({ data: { unitId: unit.id, difficulty, sort, published, bodyMd, answerMd, solutionMd } });
    const low = await make("low", 1, true, "하 문항 본문", "하 정답", "하 해설 풀이");
    const mid = await make("mid", 1, true, "중 문항 본문", "중 정답", "중 비공개 해설");
    const hidden = await make("low", 2, false, "비공개 문항 본문", "비공개 정답", "비공개 해설");
    return { unitId: unit.id, lowId: low.id, midId: mid.id, hiddenId: hidden.id };
  } finally {
    await db.$disconnect();
  }
}

/** 문항의 공개 여부·삭제를 DB에서 바꾼다(교사가 문항을 고친 것). */
export async function changeProblem(problemId: string, change: { published?: boolean; remove?: boolean }): Promise<void> {
  const db = createTestDb();
  try {
    if (change.remove) await db.problem.delete({ where: { id: problemId } });
    else await db.problem.update({ where: { id: problemId }, data: { published: change.published } });
  } finally {
    await db.$disconnect();
  }
}

/** 업로드 요청을 붙잡아 응답하지 않는다. 돌려주는 함수는 다음에 붙잡힌 요청을 서버로 보내고(`fail`을 주면 보내지 않고 그 상태로 답하고, `index`로 붙잡힌 순서를 고른다) 응답 상태를 알려 준다. */
export async function holdUploads(page: Page) {
  const held: Route[] = [];
  await page.route("**/attachments?*", (route) => void held.push(route));
  return async (fail?: number, index = 0) => {
    await expect.poll(() => held.length).toBeGreaterThan(index);
    const [route] = held.splice(index, 1);
    if (fail) {
      await route.fulfill({ status: fail, json: {} });
      return fail;
    }
    const response = page.waitForResponse((r) => r.request() === route.request());
    await route.continue(); // route.fetch는 WebKit에서 파일 본문을 잃는다
    return (await response).status();
  };
}

/** `row`번째 행(기본 1)의 사진 창에서 한 장을 골라 올리는 중에 창을 닫는다. */
export async function uploadAndClose(page: Page, buffer: Buffer, row = 1) {
  await page.getByRole("button", { name: new RegExp(`^${row}번째 행 사진 \\(사진 창 열기\\)`) }).click();
  await page.getByTestId("photo-pick-input").setInputFiles({ name: "a.png", mimeType: "image/png", buffer });
  await expect(page.getByTestId("photo-progress")).toBeVisible();
  await page.getByTestId("photo-dialog").getByRole("button", { name: "완료" }).click();
}

/** 지금 고친 보관분이 지워질 수 있는 날(서울, "M월 D일") */
export const purgeDay = () => new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric" }).format(new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));

