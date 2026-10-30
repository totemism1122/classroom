// 강좌 홈 위에 한 번 보여 주는 로그인 안내의 종류. 서버 페이지는 쿼리(notice)를 이 목록으로만 해석한다.
// - auto-login: 이 기기에 남은 remember로 자동 로그인됐다(공용 기기에서는 다른 학생의 계정일 수 있다, ADR 0013).
// - remember-off: "이 기기 기억"을 골랐지만 이 강좌는 쓰지 않는다.
export const NOTICE_KINDS = ["auto-login", "remember-off"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export const parseNotice = (value: string | string[] | undefined): NoticeKind | undefined => NOTICE_KINDS.find((kind) => kind === value);
