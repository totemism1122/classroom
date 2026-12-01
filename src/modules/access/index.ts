// 시간대 검사(절대 규칙 3): 열림·닫힘 판정은 isOpen 하나로만 한다. 직접 시각 비교 금지, 서버 시각은 Asia/Seoul(src/lib/time.ts).
//
// 3단계(ADR 0022 6절): 판정 로직이 없어 항상 열려 있다. 학생이 엔트리를 쓰는 모든 라우트가 이미 이 함수를 부르고
// (tests/unit/entry-write-open-static.test.ts가 연결 누락을 막는다), 4단계는 이 함수 안만 채운다.
// 4단계에서 채울 것: manual_opens 유효 → overrides 해당일 → access_windows 순의 판정(ARCHITECTURE 4절).
// 시간 외에는 호출부가 423으로 답한다(`if (!(await isOpen(...))) throw new HttpError(423, ..., "closed")`).

/** 시간대 검사가 걸리는 학생 탭. 엔트리는 템플릿의 mode가 탭을 정한다(assessment → assessment, portfolio → portfolio). */
export type AccessTab = "materials" | "problems" | "portfolio" | "assessment" | "ai";

/** 이 강좌의 이 탭이 `now`에 열려 있는가. 3단계에서는 항상 true. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- 시그니처는 4단계가 그대로 쓴다. 인자는 판정 로직이 들어올 때 쓰인다.
export async function isOpen(courseId: string, tab: AccessTab, now: Date): Promise<boolean> {
  return true;
}
