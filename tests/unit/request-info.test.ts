import { describe, expect, it } from "vitest";
import { DID_COOKIE, DID_MAX_AGE_SECONDS, didCookie, generateDid, isValidDid } from "@/modules/auth/device";
import { UNKNOWN_IP, clientIp, isSameOrigin, summarizeUserAgent } from "@/modules/auth/request-info";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { SESSION_COOKIE } from "@/modules/auth/session";

describe("clientIp: X-Forwarded-For의 맨 오른쪽 값", () => {
  it("값이 하나면 그대로", () => {
    expect(clientIp("203.0.113.7")).toBe("203.0.113.7");
  });
  it("여러 값이면 맨 오른쪽 (클라이언트가 왼쪽에 쓴 값은 믿지 않는다)", () => {
    expect(clientIp("1.1.1.1, 2.2.2.2 ,203.0.113.7")).toBe("203.0.113.7");
  });
  it("없거나 비어 있으면 unknown 하나로 묶는다", () => {
    expect(clientIp(null)).toBe(UNKNOWN_IP);
    expect(clientIp("")).toBe(UNKNOWN_IP);
    expect(clientIp(" , ")).toBe(UNKNOWN_IP);
  });
  it("끝에 빈 항목이 있어도 마지막 실제 값을 쓴다", () => {
    expect(clientIp("1.1.1.1, 9.9.9.9,")).toBe("9.9.9.9");
  });
});

describe("isSameOrigin", () => {
  it("Origin이 없으면 통과", () => {
    expect(isSameOrigin(null, "school.example")).toBe(true);
  });
  it("호스트(포트 포함)가 같아야 통과", () => {
    expect(isSameOrigin("https://school.example", "school.example")).toBe(true);
    expect(isSameOrigin("https://localhost:3443", "localhost:3443")).toBe(true);
    expect(isSameOrigin("https://evil.example", "school.example")).toBe(false);
    expect(isSameOrigin("https://school.example:8443", "school.example")).toBe(false);
  });
  it("null·깨진 Origin은 거부", () => {
    expect(isSameOrigin("null", "school.example")).toBe(false);
    expect(isSameOrigin("not a url", "school.example")).toBe(false);
  });
});

describe("summarizeUserAgent", () => {
  const cases: [string, string][] = [
    [
      "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      "iPad Safari",
    ],
    [
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      "ChromeOS Chrome",
    ],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 CriOS/124.0 Mobile/15E148 Safari/604.1", "iPhone Chrome"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Edg/124.0", "Windows Edge"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0", "Windows Firefox"],
  ];
  it.each(cases)("%s -> %s", (ua, expected) => {
    expect(summarizeUserAgent(ua)).toBe(expected);
  });
  it("모르거나 없으면 Other (UA 원문을 싣지 않는다)", () => {
    expect(summarizeUserAgent(null)).toBe("Other");
    expect(summarizeUserAgent("")).toBe("Other");
    expect(summarizeUserAgent("curl/8.5.0")).toBe("Other");
    expect(summarizeUserAgent("x".repeat(5000))).toBe("Other");
  });
});

describe("parseCookieHeader", () => {
  it("이름으로 값을 꺼내고, 같은 이름이 여러 번이면 첫 값", () => {
    const jar = parseCookieHeader(`a=1; ${SESSION_COOKIE}=tok=en; a=2; ${DID_COOKIE}=did`);
    expect(jar.get("a")?.value).toBe("1");
    expect(sessionTokenFrom(jar)).toBe("tok=en");
    expect(jar.get(DID_COOKIE)?.value).toBe("did");
    expect(jar.get("none")).toBeUndefined();
  });
  it("헤더가 없거나 비어 있으면 빈 저장소", () => {
    expect(sessionTokenFrom(parseCookieHeader(null))).toBeUndefined();
    expect(sessionTokenFrom(parseCookieHeader(""))).toBeUndefined();
    expect(parseCookieHeader("garbage; =x").get("")).toBeUndefined();
  });
});

describe("did 쿠키 (ADR 0012)", () => {
  it("이름은 __Host- 접두사, 값은 16바이트 base64url", () => {
    expect(DID_COOKIE).toBe("__Host-classroom_did");
    const did = generateDid();
    expect(did).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(generateDid()).not.toBe(did);
  });
  it("속성: HttpOnly · Secure · SameSite=Lax · Path=/ · 1년, Domain 없음", () => {
    const header = didCookie("a".repeat(22));
    expect(header.split("; ")).toEqual(
      expect.arrayContaining([`${DID_COOKIE}=${"a".repeat(22)}`, "HttpOnly", "Secure", "SameSite=Lax", "Path=/", `Max-Age=${DID_MAX_AGE_SECONDS}`]),
    );
    expect(DID_MAX_AGE_SECONDS).toBe(365 * 24 * 3600);
    expect(header).not.toMatch(/Domain=/i);
  });
  it("형식이 틀린 값은 유효하지 않다", () => {
    expect(isValidDid(generateDid())).toBe(true);
    for (const bad of [undefined, "", "short", "a".repeat(23), "a".repeat(21) + "!", "a".repeat(21) + " "]) {
      expect(isValidDid(bad), String(bad)).toBe(false);
    }
  });
});
