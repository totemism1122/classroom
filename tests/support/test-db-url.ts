export const DB_NAME = "classroom_test";

// 사용자·비밀번호·DB 이름이 고정이므로 포트만 알면 주소를 알 수 있다(E2E의 앱 서버 환경변수용).
// playwright.config.ts가 가볍게 import하도록 embedded-postgres와 분리했다.
export const testDbUrl = (port: number) => `postgresql://postgres:password@127.0.0.1:${port}/${DB_NAME}`;
