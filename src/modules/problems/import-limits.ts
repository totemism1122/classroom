// 문항 일괄 등록의 한도. 화면(브라우저)도 올리기 전에 안내하므로, 마크다운 파이프라인을 끌어오는 파서와 따로 둔다.

/** 요청 본문(xlsx 바이트) 상한. 서버가 막고, 화면도 올리기 전에 안내한다. */
export const PROBLEM_IMPORT_MAX_BYTES = 1024 * 1024;
/** 한 번에 읽는 문항 수(빈 줄·머리글 제외, 오류 줄 포함) */
export const PROBLEM_IMPORT_MAX_ROWS = 100;
