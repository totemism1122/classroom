import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { toDateColumn, toTimeColumn } from "@/lib/time";
import { isOpen, tabStatuses, type AccessTab } from "@/modules/access";
import { makeCourse, makeTeacher } from "./support/builders";
import { resetDb } from "./support/reset";

// ADR 0024 2절: isOpen이 DB의 manual_opens·access_overrides·access_windows를 읽어 판정한다(순수 표는 tests/unit/access-rules.test.ts).
// 2027-03-08은 월요일. 시각은 KST 벽시계다.

const kst = (text: string) => new Date(`${text}+09:00`);
const hm = (h: number, m = 0) => h * 3600 + m * 60;

let courseA: { id: string };
let courseB: { id: string };

const addWindow = (courseId: string, tab: AccessTab, weekday: number, start: number, end: number) =>
  db.accessWindow.create({ data: { courseId, tab, weekday, startTime: toTimeColumn(start), endTime: toTimeColumn(end) } });
const addOverride = (courseId: string, tab: AccessTab, date: string, mode: "open" | "closed") =>
  db.accessOverride.create({ data: { courseId, tab, onDate: toDateColumn(date), mode } });
const addManual = (courseId: string, tab: AccessTab, untilAt: Date, createdAt: Date) =>
  db.manualOpen.create({ data: { courseId, tab, untilAt, createdAt } });

beforeAll(async () => {
  await resetDb();
  const teacher = await makeTeacher();
  courseA = await makeCourse({ teacher });
  courseB = await makeCourse({ teacher });
});
afterAll(async () => {
  await db.$disconnect();
});
beforeEach(async () => {
  await db.manualOpen.deleteMany();
  await db.accessOverride.deleteMany();
  await db.accessWindow.deleteMany();
});

describe("isOpen: DB에서 읽어 판정", () => {
  it("시간표가 하나도 없으면 모든 탭이 언제나 열림", async () => {
    for (const tab of ["materials", "problems", "portfolio", "assessment", "ai"] as const) {
      expect(await isOpen(courseA.id, tab, kst("2027-03-13T03:00:00")), tab).toBe(true);
    }
  });

  it("시작 정각 열림, 종료 정각 닫힘, 요일이 다르면 닫힘(time 열은 KST 벽시계 값)", async () => {
    await addWindow(courseA.id, "assessment", 1, hm(9), hm(10));
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T08:59:59"))).toBe(false);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T09:00:00"))).toBe(true);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T09:59:59"))).toBe(true);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T10:00:00"))).toBe(false);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-09T09:30:00"))).toBe(false);
  });

  it("KST 0~9시: UTC로는 전날 15~24시여도 한국 요일·날짜로 판정한다", async () => {
    await addWindow(courseA.id, "portfolio", 1, 0, hm(9)); // 월 00:00~09:00
    expect(await isOpen(courseA.id, "portfolio", new Date("2027-03-07T15:00:00Z"))).toBe(true);
    expect(await isOpen(courseA.id, "portfolio", new Date("2027-03-08T00:00:00Z"))).toBe(false);
    await addOverride(courseA.id, "problems", "2027-03-08", "closed");
    expect(await isOpen(courseA.id, "problems", new Date("2027-03-07T15:00:00Z"))).toBe(false); // 한국은 이미 월요일
    expect(await isOpen(courseA.id, "problems", new Date("2027-03-07T14:59:59Z"))).toBe(true);
  });

  it("override: closed는 시간표 안을 닫고 open은 시간표 밖을 연다", async () => {
    await addWindow(courseA.id, "assessment", 1, hm(9), hm(10));
    await addOverride(courseA.id, "assessment", "2027-03-08", "closed");
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T09:30:00"))).toBe(false);
    await addOverride(courseA.id, "assessment", "2027-03-15", "open");
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-15T14:00:00"))).toBe(true);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-22T14:00:00"))).toBe(false);
  });

  it("manual_open이 유효하면 override closed와 시간표 밖을 이기고, until_at 정각에 만료된다", async () => {
    await addWindow(courseA.id, "assessment", 1, hm(9), hm(10));
    await addOverride(courseA.id, "assessment", "2027-03-08", "closed");
    await addManual(courseA.id, "assessment", kst("2027-03-08T14:30:00"), kst("2027-03-08T14:00:00"));
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T14:10:00"))).toBe(true);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T14:29:59"))).toBe(true);
    expect(await isOpen(courseA.id, "assessment", kst("2027-03-08T14:30:00"))).toBe(false);
  });

  it("다른 탭·다른 강좌의 시간표·예외·수동 열기는 영향이 없다", async () => {
    await addWindow(courseA.id, "assessment", 1, hm(9), hm(10));
    await addOverride(courseA.id, "assessment", "2027-03-08", "closed");
    const at = kst("2027-03-08T09:30:00");
    expect(await isOpen(courseA.id, "materials", at)).toBe(true); // 다른 탭은 시간표 없음
    expect(await isOpen(courseB.id, "assessment", at)).toBe(true); // 다른 강좌는 시간표 없음
    await addManual(courseB.id, "assessment", kst("2027-03-08T23:00:00"), kst("2027-03-08T09:00:00"));
    expect(await isOpen(courseA.id, "assessment", at)).toBe(false);
  });

  it("tabStatuses: 지금 열림과 다음 경계 시각(열림이면 closesAt, 닫힘이면 opensAt)", async () => {
    await addWindow(courseA.id, "assessment", 1, hm(9), hm(10));
    await addWindow(courseA.id, "assessment", 3, hm(9), hm(10));
    await addOverride(courseA.id, "portfolio", "2027-03-10", "closed");
    const open = await tabStatuses(courseA.id, kst("2027-03-08T09:30:00"));
    expect(open.assessment).toEqual({ open: true, closesAt: kst("2027-03-08T10:00:00").toISOString(), opensAt: null });
    expect(open.portfolio).toEqual({ open: true, closesAt: kst("2027-03-10T00:00:00").toISOString(), opensAt: null });
    expect(open.materials).toEqual({ open: true, closesAt: null, opensAt: null });
    const closed = await tabStatuses(courseA.id, kst("2027-03-08T10:00:00"));
    expect(closed.assessment).toEqual({ open: false, closesAt: null, opensAt: kst("2027-03-10T09:00:00").toISOString() });
  });
});
