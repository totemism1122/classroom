import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { formatClock, fromDateColumn, fromTimeColumn, seoulParts, toDateColumn, toTimeColumn } from "@/lib/time";
import { record } from "@/modules/audit";
import { assertWritable, loadOwnCourse, lockCourse } from "@/modules/courses/scope";
import { studentDeadlines } from "./deadlines";
import { ACCESS_TABS, accessStatuses, aiBlockStatus, type AccessStatuses, type AccessTab, type AiBlockStatus } from "./index";
import type { WindowInput } from "./window-rules";
import type { OverrideMode } from "./rules";

// 시간표 설정(ADR 0024 6절). 읽기는 학생(가드의 courseId)·교사(소유 검사)가 같은 모양의 자료를 쓰고, 쓰기는 교사만이다.
// 쓰기는 강좌 행을 잠가 같은 강좌의 동시 쓰기를 직렬화하고, 읽기 전용 학년도는 409 read_only, 감사 기록은 같은 트랜잭션에 남긴다.
// 감사 meta에는 탭·날짜·개수만 싣는다(학생 정보 없음).

export type ClockWindow = { weekday: number; start: string; end: string };
export type OverrideView = { tab: AccessTab; date: string; mode: OverrideMode };
export type ManualOpenView = { tab: AccessTab; untilAt: string };

async function windowsByTab(courseId: string): Promise<Record<AccessTab, ClockWindow[]>> {
  const rows = await db.accessWindow.findMany({
    where: { courseId },
    select: { tab: true, weekday: true, startTime: true, endTime: true },
    orderBy: [{ weekday: "asc" }, { startTime: "asc" }],
  });
  const result = Object.fromEntries(ACCESS_TABS.map((tab) => [tab, [] as ClockWindow[]])) as Record<AccessTab, ClockWindow[]>;
  for (const row of rows) {
    result[row.tab].push({ weekday: row.weekday, start: formatClock(fromTimeColumn(row.startTime)), end: formatClock(fromTimeColumn(row.endTime)) });
  }
  return result;
}

export type CourseAccess = AccessStatuses & { now: string; windows: Record<AccessTab, ClockWindow[]> };
/** deadlines: 게시·미보관 과제의 내 마감(연장 반영, templateId → ISO). 수행평가 탭이 닫혀 있으면 빈 객체(ADR 0027 6절). */
/** aiBlock: AI 질문을 막는 수행평가(묶인 다른 과목 포함, ADR 0038 7절). */
export type StudentAccess = CourseAccess & { deadlines: Record<string, string>; aiBlock: AiBlockStatus };

/** 학생 `GET courses/:courseId/access`: 탭별 지금 열림 여부·다음 경계 시각, 수행평가 진행 상태와 시간표 요약. 호출부가 requireStudent(courseId)를 통과한 courseId와 그 학생의 묶인 강좌 id만 넘긴다. */
export async function studentAccess(courseId: string, studentId: string, linkedCourseIds: string[], now: Date): Promise<StudentAccess> {
  const data = await courseAccess(courseId, now);
  return { ...data, aiBlock: await aiBlockStatus(data.assessmentSession, linkedCourseIds, now), deadlines: data.tabs.assessment.open ? await studentDeadlines(courseId, studentId) : {} };
}

/** 학생·교사 응답의 공통 부분(강좌 설정, 학생 자료 없음). 학생 강좌 홈이 첫 화면을 그릴 때도 쓴다(이슈 322). */
export async function courseAccess(courseId: string, now: Date): Promise<CourseAccess> {
  const [statuses, windows] = await Promise.all([accessStatuses(courseId, now), windowsByTab(courseId)]);
  return { now: now.toISOString(), ...statuses, windows };
}

export type TeacherAccess = CourseAccess & { overrides: OverrideView[]; manualOpens: ManualOpenView[] };

/** 교사 `GET admin/courses/:courseId/access`. 날짜 예외는 오늘(KST) 이후만, 수동 열기는 아직 유효한 것만 돌려준다(지난 것은 판정이 무시한다). */
export async function teacherAccess(teacherId: string, courseId: string, now: Date): Promise<TeacherAccess> {
  await loadOwnCourse(teacherId, courseId);
  const [base, overrides, manualOpens] = await Promise.all([
    courseAccess(courseId, now),
    db.accessOverride.findMany({
      where: { courseId, course: { teacherId }, onDate: { gte: toDateColumn(seoulParts(now).date) } },
      select: { tab: true, onDate: true, mode: true },
      orderBy: [{ onDate: "asc" }, { tab: "asc" }],
    }),
    db.manualOpen.findMany({ where: { courseId, course: { teacherId }, untilAt: { gt: now } }, select: { tab: true, untilAt: true }, orderBy: { tab: "asc" } }),
  ]);
  return {
    ...base,
    overrides: overrides.map((row) => ({ tab: row.tab, date: fromDateColumn(row.onDate), mode: row.mode })),
    manualOpens: manualOpens.map((row) => ({ tab: row.tab, untilAt: row.untilAt.toISOString() })),
  };
}

/** 쓰기 공통: 강좌를 잠그고 내 강좌·쓰기 가능 학년도임을 확인한 뒤 같은 트랜잭션에서 fn과 감사 기록을 한다. */
async function writeSettings(teacherId: string, courseId: string, fn: (tx: Prisma.TransactionClient) => Promise<{ action: string; target: string; meta: Prisma.InputJsonObject } | null>): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockCourse(tx, courseId);
    assertWritable(await loadOwnCourse(teacherId, courseId, tx));
    const event = await fn(tx);
    if (event) await record({ actorType: "teacher", actorId: teacherId, courseId, ...event }, tx);
  });
}

/** 그 탭의 시간표 전체를 바꾼다(빈 배열이면 지운다 = 그 탭은 항상 열림). */
export async function replaceWindows(teacherId: string, courseId: string, tab: AccessTab, windows: WindowInput[]): Promise<void> {
  await writeSettings(teacherId, courseId, async (tx) => {
    await tx.accessWindow.deleteMany({ where: { courseId, tab } });
    await tx.accessWindow.createMany({
      data: windows.map((w) => ({ courseId, tab, weekday: w.weekday, startTime: toTimeColumn(w.startSec), endTime: toTimeColumn(w.endSec) })),
    });
    return { action: "access.windows", target: tab, meta: { tab, count: windows.length } };
  });
}

/** 날짜 하루 전체를 열거나 닫는다. 같은 날짜가 있으면 덮어쓴다. */
export async function setOverride(teacherId: string, courseId: string, input: { tab: AccessTab; date: Date; mode: OverrideMode }): Promise<void> {
  await writeSettings(teacherId, courseId, async (tx) => {
    await tx.accessOverride.upsert({
      where: { courseId_tab_onDate: { courseId, tab: input.tab, onDate: input.date } },
      create: { courseId, tab: input.tab, onDate: input.date, mode: input.mode },
      update: { mode: input.mode },
    });
    return { action: "access.override", target: input.tab, meta: { tab: input.tab, date: fromDateColumn(input.date), mode: input.mode } };
  });
}

/** 날짜 예외를 지운다. 없으면 아무것도 하지 않는다(감사 기록 없음). */
export async function clearOverride(teacherId: string, courseId: string, input: { tab: AccessTab; date: Date }): Promise<void> {
  await writeSettings(teacherId, courseId, async (tx) => {
    const { count } = await tx.accessOverride.deleteMany({ where: { courseId, tab: input.tab, onDate: input.date } });
    return count === 0 ? null : { action: "access.override", target: input.tab, meta: { tab: input.tab, date: fromDateColumn(input.date), mode: "cleared" } };
  });
}

/** 지금부터 N분 열기. 이미 있으면 until_at을 덮어쓴다. */
export async function openManual(teacherId: string, courseId: string, input: { tab: AccessTab; minutes: number }, now: Date): Promise<ManualOpenView> {
  const untilAt = new Date(now.getTime() + input.minutes * 60_000);
  await writeSettings(teacherId, courseId, async (tx) => {
    await tx.manualOpen.upsert({
      where: { courseId_tab: { courseId, tab: input.tab } },
      create: { courseId, tab: input.tab, untilAt, createdAt: now },
      update: { untilAt, createdAt: now },
    });
    return { action: "access.manual_open", target: input.tab, meta: { tab: input.tab, minutes: input.minutes } };
  });
  return { tab: input.tab, untilAt: untilAt.toISOString() };
}

/** 수동 열기를 끝낸다. 없으면 아무것도 하지 않는다. */
export async function closeManual(teacherId: string, courseId: string, tab: AccessTab): Promise<void> {
  await writeSettings(teacherId, courseId, async (tx) => {
    const { count } = await tx.manualOpen.deleteMany({ where: { courseId, tab } });
    return count === 0 ? null : { action: "access.manual_open", target: tab, meta: { tab, ended: true } };
  });
}
