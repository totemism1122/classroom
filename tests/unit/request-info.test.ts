import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DID_COOKIE, DID_MAX_AGE_SECONDS, didCookie, generateDid, isValidDid, parseDeviceCookie, signDid, TRUST_DAYS } from "@/modules/auth/device";
import {
  UNKNOWN_IP,
  assertSameSiteRequest,
  clientIp,
  isJsonContentType,
  isSameOrigin,
  normalizeIp,
  summarizeUserAgent,
} from "@/modules/auth/request-info";
import { seoulEpochDay } from "@/lib/time";
import { parseCookieHeader, sessionTokenFrom } from "@/modules/auth/request-session";
import { SESSION_COOKIE } from "@/modules/auth/session";
import { TEST_SESSION_SECRET } from "../support/test-secrets";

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

describe("normalizeIp: IPv6는 /64, IPv4-mapped는 IPv4", () => {
  const cases: [string, string][] = [
    ["203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:DB8:0001:0002::1", "2001:db8:1:2::/64"], // 대소문자·앞자리 0
    ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"], // 같은 /64의 다른 주소
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"], // 다른 /64
    ["2001:db8::1", "2001:db8:0:0::/64"], // 압축 표기
    ["2001:db8:0:0:0:0:0:1", "2001:db8:0:0::/64"], // 풀어 쓴 표기
    ["::1", "0:0:0:0::/64"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["::FFFF:1.2.3.4", "1.2.3.4"],
    ["0:0:0:0:0:ffff:0102:0304", "1.2.3.4"],
    ["[2001:db8::1]", "2001:db8:0:0::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::ffff:0:1.2.3.4", "0:0:0:0::/64"], // IPv4-mapped가 아니라 일반 IPv6(SIIT)
    ["not-an-ip", "not-an-ip"],
  ];
  it.each(cases)("%s -> %s", (raw, expected) => {
    expect(normalizeIp(raw)).toBe(expected);
  });
  it("clientIp도 맨 오른쪽 값을 정규화한다", () => {
    expect(clientIp("1.1.1.1, 2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(clientIp("::ffff:9.9.9.9")).toBe("9.9.9.9");
  });
});

describe("assertSameSiteRequest · isJsonContentType", () => {
  const req = (headers: Record<string, string>) => new Request("https://school.test/api/auth/logout", { method: "POST", headers });
  it("Origin이 같거나 없고 cross-site가 아니면 통과", () => {
    expect(() => assertSameSiteRequest(req({}))).not.toThrow();
    expect(() => assertSameSiteRequest(req({ origin: "https://school.test", "sec-fetch-site": "same-origin" }))).not.toThrow();
    expect(() => assertSameSiteRequest(req({ "sec-fetch-site": "same-site" }))).not.toThrow();
    expect(() => assertSameSiteRequest(req({ "sec-fetch-site": "none" }))).not.toThrow();
  });
  it("다른 Origin이거나 cross-site면 403", () => {
    const bad: Record<string, string>[] = [{ origin: "https://evil.test" }, { "sec-fetch-site": "cross-site" }, { origin: "null" }];
    for (const headers of bad) {
      expect(() => assertSameSiteRequest(req(headers))).toThrowError(expect.objectContaining({ status: 403 }));
    }
  });
  it("application/json은 파라미터·대소문자·공백을 허용한다", () => {
    for (const v of ["application/json", "application/json; charset=utf-8", "APPLICATION/JSON", " application/json ;x=1"]) {
      expect(isJsonContentType(v), v).toBe(true);
    }
    for (const v of [null, "", "text/plain", "application/jsonp", "application/ld+json", "json"]) {
      expect(isJsonContentType(v), String(v)).toBe(false);
    }
  });
});

describe("신뢰 기기 did 서명 (ADR 0012 보강)", () => {
  const TODAY = 20_000; // 임의의 epoch 일수
  beforeEach(() => vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET));
  afterEach(() => vi.unstubAllEnvs());

  it("signDid는 <did>.<issuedDay>.<tag>이고 tag는 43자 base64url", () => {
    const did = generateDid();
    const signed = signDid(did, TODAY);
    expect(signed.startsWith(`${did}.${TODAY}.`)).toBe(true);
    expect(signed.split(".")[2]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signDid(did, TODAY)).toBe(signed);
    expect(signDid(did, TODAY + 1)).not.toBe(signed);
    expect(signDid(generateDid(), TODAY)).not.toBe(signed);
  });

  it("서명이 맞고 발급 후 90일 이내면 신뢰하고 발급일을 돌려준다", () => {
    const did = generateDid();
    expect(parseDeviceCookie(signDid(did, TODAY), TODAY)).toEqual({ did, trusted: true, issuedDay: TODAY });
    expect(parseDeviceCookie(signDid(did, TODAY), TODAY + TRUST_DAYS - 1)?.trusted).toBe(true); // 89일째
    expect(parseDeviceCookie(signDid(did, TODAY), TODAY + TRUST_DAYS)?.trusted).toBe(true); // 90일째까지
  });

  it("91일째부터는 서명이 맞아도 일반 did로 취급한다", () => {
    const did = generateDid();
    expect(parseDeviceCookie(signDid(did, TODAY), TODAY + TRUST_DAYS + 1)).toEqual({ did, trusted: false });
    expect(parseDeviceCookie(signDid(did, TODAY), TODAY + 365)).toEqual({ did, trusted: false });
  });

  it("발급일이 미래이면 일반 did로 취급한다", () => {
    const did = generateDid();
    expect(parseDeviceCookie(signDid(did, TODAY + 1), TODAY)).toEqual({ did, trusted: false });
  });

  it("발급일을 위조하면 서명이 맞지 않아 일반 did다 (만료를 늘릴 수 없다)", () => {
    const did = generateDid();
    const [, , tag] = signDid(did, TODAY).split(".");
    const forgedLater = `${did}.${TODAY + 80}.${tag}`;
    expect(parseDeviceCookie(forgedLater, TODAY + 100)).toEqual({ did, trusted: false });
    expect(parseDeviceCookie(`${did}.${TODAY - 80}.${tag}`, TODAY)).toEqual({ did, trusted: false });
  });

  it("서명 없음·틀린 tag·모양이 다른 값은 일반 did, did 형식이 틀리면 undefined", () => {
    const did = generateDid();
    const signed = signDid(did, TODAY);
    const cases = [did, `${did}.`, `${did}.${TODAY}`, `${did}.${TODAY}.`, `${did}.${TODAY}.${"A".repeat(43)}`, `${did}.${signed.split(".")[2]}`];
    for (const value of cases) expect(parseDeviceCookie(value, TODAY), value).toEqual({ did, trusted: false });
    for (const value of [`${signed}x`, `${signed}.y`, `${did}.${TODAY}x.${signed.split(".")[2]}`, `${did}.0${TODAY}.${signed.split(".")[2]}`, `${did}.-1.tag`, `${did}.1.5.tag`]) {
      expect(parseDeviceCookie(value, TODAY)?.trusted, value).toBe(false);
    }
    for (const bad of [undefined, "", ".1.tag", "short.1.tag", `${did}x.${TODAY}.${"A".repeat(43)}`]) {
      expect(parseDeviceCookie(bad, TODAY), String(bad)).toBeUndefined();
    }
  });

  it("비밀이 바뀌면 이전 서명은 무효다", () => {
    const did = generateDid();
    const signed = signDid(did, TODAY);
    vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET + "-rotated");
    expect(parseDeviceCookie(signed, TODAY)).toEqual({ did, trusted: false });
  });
});

describe("seoulEpochDay", () => {
  it("서울 기준 날짜의 epoch 일수다 (UTC 날짜와 다를 수 있다)", () => {
    expect(seoulEpochDay(new Date("1970-01-01T00:00:00+09:00"))).toBe(0);
    expect(seoulEpochDay(new Date("1970-01-01T08:59:59+09:00"))).toBe(0);
    expect(seoulEpochDay(new Date("1970-01-02T00:00:00+09:00"))).toBe(1);
    // UTC로는 2094-04-01 15:30이지만 서울은 4월 2일 00:30
    expect(seoulEpochDay(new Date("2094-04-01T15:30:00Z"))).toBe(seoulEpochDay(new Date("2094-04-02T12:00:00+09:00")));
    expect(seoulEpochDay(new Date("2094-04-02T00:00:00+09:00")) - seoulEpochDay(new Date("2094-04-01T23:59:59+09:00"))).toBe(1);
  });
});
