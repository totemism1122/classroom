import { isOpen } from "@/modules/access";
import type { SheetMode } from "./types";

/**
 * 지금 닫혀 있어 읽기까지 막는 표 탭(ADR 0024 2절). 수행평가만 읽기를 막는다(과제가 미리 보이지 않게). 포트폴리오는 시간 밖에도 읽는다(쓰기만 막는다, ADR 0022 6절).
 * 학생이 수행평가 표를 읽는 모든 경로(목록 API·한 건 읽기·화면)가 이 함수로 판정한다: 목록은 닫힌 탭의 항목을 빼고 `closedTabs`를 싣고, 한 건 읽기는 423 `closed`다.
 */
export async function closedSheetTabs(courseId: string, now: Date): Promise<SheetMode[]> {
  return (await isOpen(courseId, "assessment", now)) ? [] : ["assessment"];
}
