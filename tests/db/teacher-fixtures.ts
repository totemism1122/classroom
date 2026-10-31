import { generateSync } from "otplib";
import type { TeacherRole } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { encryptSecret } from "@/modules/auth/totp-secret";
import { generateTotpSecret } from "@/modules/auth/totp";

// 교사 로그인·계정 관리 시험이 함께 쓰는 도구. TOTP_ENC_KEY가 환경에 설정되어 있어야 한다(vi.stubEnv).

export const SITE = "https://school.test";
export const IPAD_UA =
  "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

export type RequestOptions = {
  body?: unknown;
  raw?: string;
  /** 세션 쿠키 값 (Cookie 헤더로 실어 보낸다) */
  session?: string;
  /** 교사 신뢰 표시 쿠키 값 (__Host-classroom_tdev) */
  device?: string;
  ip?: string;
  origin?: string | null;
  contentType?: string | null;
  secFetchSite?: string;
};

export function jsonRequest(path: string, opts: RequestOptions = {}): Request {
  const headers: Record<string, string> = { "user-agent": IPAD_UA };
  if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
  if (opts.secFetchSite) headers["sec-fetch-site"] = opts.secFetchSite;
  const cookies = [
    opts.session ? `__Host-classroom_session=${opts.session}` : "",
    opts.device ? `__Host-classroom_tdev=${opts.device}` : "",
  ].filter(Boolean);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (opts.ip !== undefined) headers["x-forwarded-for"] = opts.ip;
  if (opts.origin !== null) headers.origin = opts.origin ?? SITE;
  return new Request(`${SITE}${path}`, { method: "POST", headers, body: opts.raw ?? JSON.stringify(opts.body ?? {}) });
}

export const setCookie = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
export const sessionOf = (res: Response) =>
  setCookie(res, "__Host-classroom_session")?.split(";")[0].split("=").slice(1).join("=");
export const deviceOf = (res: Response) => setCookie(res, "__Host-classroom_tdev")?.split(";")[0].split("=").slice(1).join("=");
export const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

export type TeacherSpec = {
  email: string;
  passwordHash: string;
  role?: TeacherRole;
  /** 있으면 TOTP를 등록한 교사로 만든다 (비밀은 base32 평문, 암호화해서 저장) */
  totpSecret?: string;
  mustChangePassword?: boolean;
  tempPasswordExpiresAt?: Date | null;
  disabledAt?: Date | null;
};

export async function createTeacher(spec: TeacherSpec) {
  const id = crypto.randomUUID();
  return db.teacher.create({
    data: {
      id,
      email: spec.email,
      passwordHash: spec.passwordHash,
      role: spec.role ?? "owner",
      totpSecretEnc: spec.totpSecret ? encryptSecret(spec.totpSecret, id) : null,
      totpEnabledAt: spec.totpSecret ? new Date() : null,
      mustChangePassword: spec.mustChangePassword ?? false,
      tempPasswordExpiresAt: spec.tempPasswordExpiresAt ?? null,
      disabledAt: spec.disabledAt ?? null,
    },
  });
}

export const newSecret = generateTotpSecret;

/** 지금(가짜 시계 포함) 또는 at 시각의 TOTP 코드 */
export function codeFor(secret: string, at: Date = new Date()): string {
  return generateSync({ secret, epoch: Math.floor(at.getTime() / 1000) });
}

/** 허용 범위(±1 step)의 어느 코드와도 다른 6자리 */
export function wrongCode(secret: string, at: Date = new Date()): string {
  const valid = new Set([-30_000, 0, 30_000].map((offset) => codeFor(secret, new Date(at.getTime() + offset))));
  return ["000000", "000001", "000002", "000003"].find((c) => !valid.has(c))!;
}

export function secretFromUri(uri: string): string {
  const secret = new URL(uri).searchParams.get("secret");
  if (!secret) throw new Error("otpauth URI에 secret이 없습니다.");
  return secret;
}
