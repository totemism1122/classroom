// 자료 게시판의 길이·개수 상한. 서버(service·input)와 교사 화면이 같은 값을 쓰도록 서버 코드에 의존하지 않는 파일에 둔다.

export const MAX_TITLE_LENGTH = 100;
/** 자료 본문(마크다운) 글자 수 상한(ADR 0018 7절) */
export const MAX_BODY_LENGTH = 50_000;
export const MAX_FILE_TITLE_LENGTH = 200;
/** 자료 하나에 붙일 수 있는 첨부(파일·링크) 수 */
export const MAX_FILES_PER_MATERIAL = 20;
