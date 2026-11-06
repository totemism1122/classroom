import { describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  PASSWORD_CHANGE_SESSION_SECONDS,
  STUDENT_SESSION_SECONDS,
  TEACHER_SESSION_SECONDS,
  clearedSessionCookie,
  generateSessionToken,
  hashSessionToken,
  sessionCookie,
} from "@/modules/auth/session";

describe("세션 쿠키 속성 (ARCHITECTURE 4절)", () => {
  it("유효 시간: 학생 12h, 교사 8h, 교체 전(임시 비밀번호) 교사 10분", () => {
    expect(STUDENT_SESSION_SECONDS).toBe(12 * 3600);
    expect(TEACHER_SESSION_SECONDS).toBe(8 * 3600);
    expect(PASSWORD_CHANGE_SESSION_SECONDS).toBe(10 * 60);
  });

  it("HttpOnly · Secure · SameSite=Lax · Path=/ 이고 Domain은 없다", () => {
    const header = sessionCookie("abc", STUDENT_SESSION_SECONDS);
    const attrs = header.split("; ");
    expect(attrs[0]).toBe(`${SESSION_COOKIE}=abc`);
    expect(attrs).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=43200"]));
    expect(header).not.toMatch(/Domain=/i);
  });

  it("쿠키 이름은 __Host- 접두사를 쓴다 (Secure·Path=/·Domain 없음을 브라우저가 강제)", () => {
    expect(SESSION_COOKIE.startsWith("__Host-")).toBe(true);
  });

  it("삭제용 쿠키도 같은 속성에 Max-Age=0이다", () => {
    const attrs = clearedSessionCookie().split("; ");
    expect(attrs[0]).toBe(`${SESSION_COOKIE}=`);
    expect(attrs).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=0"]));
  });
});

describe("세션 토큰", () => {
  it("32바이트 CSPRNG 값을 base64url로 만들고 매번 다르다", () => {
    const tokens = Array.from({ length: 50 }, generateSessionToken);
    expect(new Set(tokens).size).toBe(50);
    for (const t of tokens) {
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32바이트 = 43자
    }
  });

  it("해시는 SHA-256 hex(64자)이며 원 토큰과 다르고 결정적이다", () => {
    const token = generateSessionToken();
    const hash = hashSessionToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(hashSessionToken(token)).toBe(hash);
    // 알려진 값: sha256("abc")
    expect(hashSessionToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
