import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptSecret, encryptSecret } from "@/modules/auth/totp-secret";
import { TEST_TOTP_ENC_KEY } from "../support/test-secrets";

afterEach(() => vi.unstubAllEnvs());
const useKey = (key = TEST_TOTP_ENC_KEY) => vi.stubEnv("TOTP_ENC_KEY", key);
const PLAIN = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const AAD = "7f6a4b3e-0000-4000-8000-000000000001";

describe("TOTP 비밀 암호화 (AES-256-GCM)", () => {
  it("암호화한 값을 같은 키로 복호화하면 원문이 나온다", () => {
    useKey();
    const blob = encryptSecret(PLAIN, AAD);
    expect(decryptSecret(blob, AAD)).toBe(PLAIN);
  });

  it("암호문에 평문이 들어 있지 않고, 같은 입력도 매번 다른 암호문이 나온다(IV 무작위)", () => {
    useKey();
    const a = encryptSecret(PLAIN, AAD);
    const b = encryptSecret(PLAIN, AAD);
    expect(a).not.toContain(PLAIN);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("키가 다르면 복호화에 실패한다", () => {
    useKey();
    const blob = encryptSecret(PLAIN, AAD);
    useKey(randomBytes(32).toString("base64"));
    expect(() => decryptSecret(blob, AAD)).toThrow();
  });

  it("암호문이 변조되면 실패한다", () => {
    useKey();
    const [v, iv, ct, tag] = encryptSecret(PLAIN, AAD).split(".");
    const flipped = Buffer.from(ct, "base64url");
    flipped[0] ^= 1;
    expect(() => decryptSecret([v, iv, flipped.toString("base64url"), tag].join("."), AAD)).toThrow();
    expect(() => decryptSecret([v, iv, ct, Buffer.alloc(16).toString("base64url")].join("."), AAD)).toThrow();
  });

  it("다른 교사의 AAD로는 복호화되지 않는다(암호문 바꿔치기 방지)", () => {
    useKey();
    const blob = encryptSecret(PLAIN, AAD);
    expect(() => decryptSecret(blob, "7f6a4b3e-0000-4000-8000-000000000002")).toThrow();
  });

  it("형식이 틀린 입력은 실패한다", () => {
    useKey();
    for (const bad of ["", "v1", "v2.a.b.c", "v1.a.b", "plain-secret"]) expect(() => decryptSecret(bad, AAD), bad).toThrow();
  });

  it("키가 없거나 32바이트가 아니면 암호화·복호화 모두 throw한다", () => {
    expect(() => encryptSecret(PLAIN, AAD)).toThrow(/TOTP_ENC_KEY/);
    useKey(randomBytes(16).toString("base64"));
    expect(() => encryptSecret(PLAIN, AAD)).toThrow(/32바이트/);
    useKey(randomBytes(48).toString("base64"));
    expect(() => encryptSecret(PLAIN, AAD)).toThrow(/32바이트/);
    useKey("not base64 !!!");
    expect(() => encryptSecret(PLAIN, AAD)).toThrow();
  });
});
