import { generateSync } from "otplib";
import { describe, expect, it } from "vitest";
import { TOTP_STEP_SECONDS, buildOtpauthUri, generateTotpSecret, verifyTotpCode } from "@/modules/auth/totp";

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
// TOTP step은 UTC 에포크 기준(서울 시각과 무관)이다. step = floor(epoch / 30)
const T0 = new Date("2027-03-02T01:00:00.000Z");
const stepOf = (d: Date) => Math.floor(d.getTime() / 1000 / TOTP_STEP_SECONDS);
const at = (offsetSeconds: number) => new Date(T0.getTime() + offsetSeconds * 1000);
const codeAt = (d: Date) => generateSync({ secret: SECRET, epoch: Math.floor(d.getTime() / 1000) });

describe("TOTP 검증 (6자리, 30초, ±1 step)", () => {
  it("현재 step의 코드는 통과하고 step 번호를 돌려준다", () => {
    expect(verifyTotpCode(SECRET, codeAt(T0), T0)).toEqual({ valid: true, step: stepOf(T0) });
  });

  it("직전·다음 step(±1)은 통과한다", () => {
    expect(verifyTotpCode(SECRET, codeAt(at(-30)), T0)).toEqual({ valid: true, step: stepOf(T0) - 1 });
    expect(verifyTotpCode(SECRET, codeAt(at(30)), T0)).toEqual({ valid: true, step: stepOf(T0) + 1 });
  });

  it("2 step 떨어진 코드는 거부한다", () => {
    expect(verifyTotpCode(SECRET, codeAt(at(-60)), T0)).toEqual({ valid: false });
    expect(verifyTotpCode(SECRET, codeAt(at(60)), T0)).toEqual({ valid: false });
  });

  it("틀린 코드·형식이 틀린 입력은 거부한다 (공백·하이픈은 제거)", () => {
    const good = codeAt(T0);
    const wrong = good === "000000" ? "000001" : "000000";
    expect(verifyTotpCode(SECRET, wrong, T0).valid).toBe(false);
    for (const bad of ["", "12345", "1234567", "abcdef", "12 34 5", `${good}0`]) expect(verifyTotpCode(SECRET, bad, T0).valid, bad).toBe(false);
    expect(verifyTotpCode(SECRET, `${good.slice(0, 3)} ${good.slice(3)}`, T0).valid).toBe(true);
    expect(verifyTotpCode(SECRET, `${good.slice(0, 3)}-${good.slice(3)}`, T0).valid).toBe(true);
  });
});

describe("TOTP 비밀·otpauth URI", () => {
  it("비밀은 base32 160비트 이상이고 매번 다르다", () => {
    const a = generateTotpSecret();
    expect(a).toMatch(/^[A-Z2-7]{32,}$/);
    expect(generateTotpSecret()).not.toBe(a);
  });

  it("URI에 issuer·label·secret·6자리·30초가 들어 있다", () => {
    const uri = buildOtpauthUri("t@example.test", SECRET);
    const url = new URL(uri);
    expect(url.protocol).toBe("otpauth:");
    expect(url.host).toBe("totp");
    expect(decodeURIComponent(url.pathname)).toContain("t@example.test");
    expect(url.searchParams.get("secret")).toBe(SECRET);
    expect(url.searchParams.get("issuer")).toBe("Classroom");
    // 기본값(6자리, 30초, SHA1)은 URI에서 생략될 수 있고 인증 앱도 같은 기본값을 쓴다. 적혀 있다면 같아야 한다.
    expect(url.searchParams.get("digits") ?? "6").toBe("6");
    expect(url.searchParams.get("period") ?? "30").toBe("30");
    expect((url.searchParams.get("algorithm") ?? "SHA1").toUpperCase()).toBe("SHA1");
  });
});
