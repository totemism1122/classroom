// 강좌 홈 위에 한 번 보여 주는 로그인 안내의 종류. 서버 페이지는 쿼리(notice)를 이 목록으로만 해석한다.
// - auto-login: 이 기기에 남은 remember로 자동 로그인됐다(공용 기기에서는 다른 학생의 계정일 수 있다, ADR 0013).
// - signed-in: 이미 유효한 학생 세션이 있는 기기에서 로그인 화면을 열어 강좌 홈으로 보내졌다. 공용 기기에서 앞 학생이 탭만 닫고 떠났을 수 있으므로 "내가 아니에요"를 둔다.
// - switched: 묶인 다른 과목으로 바꿨다(ADR 0038 6절).
// - remember-off: "이 기기 기억"을 골랐지만 이 강좌는 쓰지 않는다.
export const NOTICE_KINDS = ["auto-login", "signed-in", "remember-off", "switched"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export const parseNotice = (value: string | string[] | undefined): NoticeKind | undefined => NOTICE_KINDS.find((kind) => kind === value);
