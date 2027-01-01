// 학생 홈의 새로 읽기(ADR 0040 5절): 탭의 열림·닫힘이 서버가 그린 화면과 달라졌을 때만 한 번 읽는다.

import type { AccessTab } from "@/modules/access";
import { TIMED_STUDENT_TABS } from "./student-tabs";

/**
 * 수행평가의 열림은 목록을 거른 판정(closedSheetTabs) 하나를 따른다. 두 판정 사이에 시각이 넘어가도
 * 「열림」이라 적고 목록은 비는 화면이 남지 않고, 다음 확인에서 달라진 것을 보고 다시 읽는다.
 */
export const withClosedTabs = <T extends { open: boolean }>(tabs: Record<AccessTab, T>, closed: readonly string[]): Record<AccessTab, T> => ({
  ...tabs,
  assessment: { ...tabs.assessment, open: !closed.includes("assessment") },
});

/** 탭들의 열림·닫힘을 한 줄로(비교용). */
export const openSignature = (tabs: Record<AccessTab, { open: boolean }>) => TIMED_STUDENT_TABS.map(({ tab }) => (tabs[tab].open ? "1" : "0")).join("");

/**
 * served는 서버가 화면을 그릴 때의 상태, polled는 방금 받은 상태, requested는 이미 새로 읽기를 청한 상태다.
 * 새로 읽기가 실패하거나 늦어도 같은 상태로는 다시 청하지 않는다.
 */
export function nextHomeRefresh(served: string, polled: string, requested: string | null): { refresh: boolean; requested: string | null } {
  if (polled === served) return { refresh: false, requested: null };
  return { refresh: polled !== requested, requested: polled };
}
