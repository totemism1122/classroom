// 시험 전용 비밀 값(32바이트 이상). 운영 값이 아니며 .env에도 쓰지 않는다. db 시험과 E2E 앱 서버가 함께 쓴다.
export const TEST_SESSION_SECRET = "test-session-secret-0123456789abcdef-xyz";
export const TEST_CODE_PEPPER = "test-code-pepper-0123456789abcdef-uvw";
// AES-256-GCM 키(32바이트, base64). 시험 전용이다.
export const TEST_TOTP_ENC_KEY = Buffer.from("test-totp-enc-key-0123456789abcd").toString("base64");
