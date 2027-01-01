import type { AccessTab } from "@/modules/access";

/** 시간표가 걸리는 학생 탭과 화면의 이름. 강좌 홈의 수업 시간 안내와 「다음에 열리는 것」이 함께 쓴다. */
export const TIMED_STUDENT_TABS: { tab: AccessTab; label: string }[] = [
  { tab: "materials", label: "수업자료" },
  { tab: "problems", label: "연습문제" },
  { tab: "portfolio", label: "포트폴리오" },
  { tab: "assessment", label: "수행평가" },
];
