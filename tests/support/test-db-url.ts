import { TEST_APP_DB_PASSWORD } from "./test-secrets";

export const DB_NAME = "classroom_test";

// 사용자·비밀번호·DB 이름이 고정이므로 포트만 알면 주소를 알 수 있다(E2E의 앱 서버 환경변수용).
// playwright.config.ts가 가볍게 import하도록 embedded-postgres와 분리했다.
export const testDbUrl = (port: number) => `postgresql://postgres:password@127.0.0.1:${port}/${DB_NAME}`;
/** E2E의 앱 서버가 쓰는 주소: 운영과 같이 app 계정(ADR 0030). db-server.ts가 db-roles로 만든다. */
export const appDbUrl = (port: number) => `postgresql://classroom_app:${TEST_APP_DB_PASSWORD}@127.0.0.1:${port}/${DB_NAME}`;
