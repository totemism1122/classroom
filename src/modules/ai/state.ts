import { db } from "@/lib/db";
import { fromDateColumn, today } from "@/lib/time";

// AI가 켜져 있는가(ADR 0024 3절): 학교 전체(ai_global) + 이 강좌(ai_settings). 시간표(isOpen)와 한도(limits)는 따로다.
// ai_global 행이 없으면 켜짐·두 달 값 null의 기본값이다(마이그레이션이 행을 넣지 않는다). 강좌 행이 없으면 꺼짐이다.

/** 이번 KST 달의 1일(YYYY-MM-01). budget_stopped_month와 비교한다. */
export function monthStartOf(at: Date): string {
  return `${today(at).slice(0, 7)}-01`;
}

async function readSwitches(courseId: string) {
  const [global, settings] = await Promise.all([
    db.aiGlobal.findUnique({ where: { id: 1 }, select: { enabled: true, budgetStoppedMonth: true } }),
    db.aiSettings.findUnique({ where: { courseId }, select: { enabled: true } }),
  ]);
  return {
    switchedOn: global?.enabled !== false && settings?.enabled === true,
    budgetStoppedMonth: global?.budgetStoppedMonth ? fromDateColumn(global.budgetStoppedMonth) : null,
  };
}

/** owner 스위치와 강좌 설정이 켜져 있는가(학생 질문 창을 보일지). 예산 차단은 창을 숨기지 않고 까닭을 보인다(이슈 270). */
export async function isAiSwitchedOn(courseId: string): Promise<boolean> {
  return (await readSwitches(courseId)).switchedOn;
}

/** 지금 질문을 받는가: 켜져 있고 이번 달이 예산으로 멈추지 않았다. */
export async function isAiEnabled(courseId: string, at: Date): Promise<boolean> {
  const { switchedOn, budgetStoppedMonth } = await readSwitches(courseId);
  return switchedOn && budgetStoppedMonth !== monthStartOf(at);
}
