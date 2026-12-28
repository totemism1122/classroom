import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { clockFile, exclusiveClock, resetServerClock, setServerClock } from "./support/clock";
import { loginStudent, seedSheetCourse } from "./support/sheets";
import { writeFileSync } from "node:fs";

// ADR 0025: 시험 시계의 동작. 프로젝트(ipad-clock·chromebook-clock)마다 자기 시계 앱과 시계 파일이 있어 두 프로젝트가 동시에 돌아도 서로의 시계를 덮어쓰지 않는다.
// 서버가 지금을 어떻게 아는지는 학생 GET access 응답의 now로 본다(시간표 화면이 쓰는 값 그대로).

test.describe.configure({ timeout: 120_000 });
exclusiveClock(test);

const YEAR = 2097;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function serverNow(page: Page, courseId: string): Promise<number> {
  const res = await page.request.get(`/api/courses/${courseId}/access`);
  expect(res.status()).toBe(200);
  return Date.parse(((await res.json()) as { now: string }).now);
}

// 세션은 로그인 순간의 서버 시계로 만료가 정해지므로, 시계를 먼저 정하고 로그인한다(시계를 먼 미래로 옮긴 뒤에는 실제 시각에 만든 세션이 만료된다).
async function loggedIn(page: Page) {
  const seed = await seedSheetCourse(1, YEAR);
  await loginStudent(page, seed.students[0].code, seed.courseId);
  return seed.courseId;
}

// 두 시계 프로젝트가 같은 날에 서로 다른 시각을 쓴다. 한 시계를 나눠 쓰면 상대가 쓴 값을 읽게 되어 어긋난다.
const OWN = (info: TestInfo) => (info.project.name === "ipad-clock" ? "2027-03-03T12:00:00+09:00" : "2027-09-09T21:30:00+09:00");

test("서버는 이 프로젝트의 시계 파일을 따르고, 다른 프로젝트가 동시에 시계를 써도 영향받지 않는다", async ({ page }, info) => {
  setServerClock(info, { at: OWN(info), running: false });
  const courseId = await loggedIn(page);
  const own = Date.parse(OWN(info));
  for (let i = 0; i < 12; i++) {
    setServerClock(info, { at: OWN(info), running: false });
    await sleep(250);
    expect(await serverNow(page, courseId), `${info.project.name} ${i}번째`).toBe(own);
  }
});

test("고정 시계는 멈춰 있고 흐르는 시계는 실제 속도로 간다", async ({ page }, info) => {
  setServerClock(info, { at: OWN(info), running: false });
  const courseId = await loggedIn(page);
  const frozenA = await serverNow(page, courseId);
  await sleep(1500);
  expect(await serverNow(page, courseId)).toBe(frozenA);

  setServerClock(info, { at: OWN(info), running: true });
  const a = await serverNow(page, courseId);
  await sleep(1500);
  const delta = (await serverNow(page, courseId)) - a;
  expect(delta).toBeGreaterThan(1400);
  expect(delta).toBeLessThan(4000);
});

test("시계 파일을 지우면 실제 시각으로 돌아온다", async ({ page }, info) => {
  setServerClock(info, { at: "2031-01-01T00:00:00+09:00", running: false });
  const courseId = await loggedIn(page);
  expect(await serverNow(page, courseId)).toBe(Date.parse("2031-01-01T00:00:00+09:00"));
  resetServerClock(info);
  expect(Math.abs((await serverNow(page, courseId)) - Date.now())).toBeLessThan(60_000);
});

test("시계 파일이 깨졌으면 조용히 실제 시각을 쓰지 않고 서버 오류가 난다", async ({ page }, info) => {
  const courseId = await loggedIn(page);
  writeFileSync(clockFile(info), "{깨짐", { mode: 0o600 });
  const res = await page.request.get(`/api/courses/${courseId}/access`);
  expect(res.status()).toBeGreaterThanOrEqual(500);
  resetServerClock(info);
  expect(Math.abs((await serverNow(page, courseId)) - Date.now())).toBeLessThan(60_000);
});
