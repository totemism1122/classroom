// 시간대 검사(절대 규칙 3): 열림·닫힘 판정은 access 모듈의 판정 함수로만 한다. 직접 시각 비교 금지, 서버 시각은 Asia/Seoul(src/lib/time.ts).
//
// 판정 순서(ADR 0024 2절): manual_opens 유효 → 그날 access_overrides → 그 탭의 access_windows가 없으면 열림 → 오늘 요일 구간. 순서·경계는 rules.ts의 순수 함수가 정한다.
// 학생이 엔트리를 쓰는 모든 라우트가 이 함수를 부르고(tests/unit/entry-write-open-static.test.ts가 연결 누락을 막는다),
// 시간 외에는 호출부가 423으로 답한다(`if (!(await isOpen(...))) throw new HttpError(423, ..., "closed")`).

import { db } from "@/lib/db";
import { addDays, fromDateColumn, fromTimeColumn, seoulParts, toDateColumn } from "@/lib/time";
import { BOUNDARY_HORIZON_DAYS, isOpenAt, isScheduledOpenAt, nextChange, type AccessData, type OverrideMode, type WindowRule } from "./rules";

/** 시간대 검사가 걸리는 학생 탭. 엔트리는 템플릿의 mode가 탭을 정한다(assessment → assessment, portfolio → portfolio). */
export type AccessTab = "materials" | "problems" | "portfolio" | "assessment" | "ai";

export const ACCESS_TABS: readonly AccessTab[] = ["materials", "problems", "portfolio", "assessment", "ai"];

/** 이 강좌의 이 탭이 `now`에 열려 있는가. */
export async function isOpen(courseId: string, tab: AccessTab, now: Date): Promise<boolean> {
  const data = (await loadAccessData(courseId, [tab], now, 0)).get(tab)!;
  return isOpenAt(data, now);
}

/**
 * 이 강좌의 수행평가가 `now`에 진행 중인가: 시간표 창·날짜 예외·지금 열기로 열려 있다(ADR 0024 2절). 진행 중이면 AI 질문을 막는다.
 * 시간표도 예외도 없어 항상 열린 탭은 진행 중이 아니다.
 */
export async function isAssessmentSession(courseId: string, now: Date): Promise<boolean> {
  const data = (await loadAccessData(courseId, ["assessment"], now, 0)).get("assessment")!;
  return isScheduledOpenAt(data, now);
}

export type TabStatus = {
  open: boolean;
  /** 열려 있을 때 닫히는 다음 순간(ISO). 닫혀 있거나 8일 안에 닫히지 않으면 null. */
  closesAt: string | null;
  /** 닫혀 있을 때 열리는 다음 순간(ISO). 열려 있거나 8일 안에 열리지 않으면 null. */
  opensAt: string | null;
};

export type AccessStatuses = {
  tabs: Record<AccessTab, TabStatus>;
  /** 수행평가 진행 상태(isAssessmentSession). open은 진행 중, closesAt은 끝나는 순간, opensAt은 다음 시작이다. */
  assessmentSession: TabStatus;
};

function statusOf(data: AccessData, now: Date, openAt: typeof isOpenAt): TabStatus {
  const open = openAt(data, now);
  const change = nextChange(data, now, BOUNDARY_HORIZON_DAYS, openAt)?.toISOString() ?? null;
  return { open, closesAt: open ? change : null, opensAt: open ? null : change };
}

/** 이 강좌의 탭별·수행평가 진행의 지금 상태와 다음 경계 시각. 학생 `GET courses/:courseId/access`와 교사 화면이 쓴다. */
export async function accessStatuses(courseId: string, now: Date): Promise<AccessStatuses> {
  const all = await loadAccessData(courseId, ACCESS_TABS, now, BOUNDARY_HORIZON_DAYS);
  const tabs = Object.fromEntries(ACCESS_TABS.map((tab) => [tab, statusOf(all.get(tab)!, now, isOpenAt)])) as Record<AccessTab, TabStatus>;
  return { tabs, assessmentSession: statusOf(all.get("assessment")!, now, isScheduledOpenAt) };
}

/** 학생의 AI 질문을 막는 수행평가: 내 과목(other=false) 또는 묶인 다른 과목(other=true, ADR 0038 7절). */
export type AiBlockStatus = TabStatus & { other: boolean };

/** `own`은 내 과목의 수행평가 진행 상태다. 내 과목이 진행 중이면 그것이 먼저이고, 아니면 묶인 과목 중 진행 중인 것, 그것도 없으면 가장 이른 다음 시작이다. */
export async function aiBlockStatus(own: TabStatus, linkedCourseIds: string[], now: Date): Promise<AiBlockStatus> {
  if (own.open) return { ...own, other: false };
  const others = await Promise.all(
    linkedCourseIds.map(async (id) => statusOf((await loadAccessData(id, ["assessment"], now, BOUNDARY_HORIZON_DAYS)).get("assessment")!, now, isScheduledOpenAt)),
  );
  const running = others.filter((s) => s.open);
  // ISO 문자열은 글자 순서가 시각 순서다. 끝나는 때를 모르는 과목이 있으면 모른다.
  if (running.length > 0) {
    const closesAt = running.some((s) => s.closesAt === null) ? null : running.map((s) => s.closesAt!).sort().at(-1)!;
    return { open: true, closesAt, opensAt: null, other: true };
  }
  const next = [own, ...others].flatMap((s) => (s.opensAt === null ? [] : [s.opensAt])).sort()[0];
  return { open: false, closesAt: null, opensAt: next ?? null, other: false };
}

/**
 * 강좌의 탭별 판정 자료를 한 번에 읽는다. `overrideDays`는 오늘부터 며칠 뒤까지의 날짜 예외를 읽을지(isOpen은 오늘만 0).
 * 강좌 설정이라 학생 열이 없다: 학생 경로는 가드의 courseId, 교사 경로는 loadOwnCourse가 소유를 검사한 courseId로만 부른다.
 */
async function loadAccessData(courseId: string, tabs: readonly AccessTab[], now: Date, overrideDays: number): Promise<Map<AccessTab, AccessData>> {
  const startDate = seoulParts(now).date;
  const [manual, overrides, windows] = await Promise.all([
    db.manualOpen.findMany({ where: { courseId, tab: { in: [...tabs] } }, select: { tab: true, untilAt: true } }),
    db.accessOverride.findMany({
      where: { courseId, tab: { in: [...tabs] }, onDate: { gte: toDateColumn(startDate), lte: toDateColumn(addDays(startDate, overrideDays)) } },
      select: { tab: true, onDate: true, mode: true },
    }),
    db.accessWindow.findMany({ where: { courseId, tab: { in: [...tabs] } }, select: { tab: true, weekday: true, startTime: true, endTime: true } }),
  ]);
  return new Map(
    tabs.map((tab) => [
      tab,
      {
        manualUntil: manual.find((row) => row.tab === tab)?.untilAt ?? null,
        overrides: new Map<string, OverrideMode>(overrides.filter((row) => row.tab === tab).map((row) => [fromDateColumn(row.onDate), row.mode])),
        windows: windows
          .filter((row) => row.tab === tab)
          .map((row): WindowRule => ({ weekday: row.weekday, startSec: fromTimeColumn(row.startTime), endSec: fromTimeColumn(row.endTime) })),
      },
    ]),
  );
}
