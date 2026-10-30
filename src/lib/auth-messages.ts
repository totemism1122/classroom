import type { ApiFailure } from "./api-client";

// 로그인 화면의 오류 문구. 실패 원인을 구분하지 않는다(코드가 틀렸는지 학생이 비활성인지 알려 주지 않는다, ADR 0012).
type Failure = Pick<ApiFailure, "status" | "code" | "message" | "retryAfter">;

/** Retry-After(초)를 "40초" 또는 올림한 "15분"으로. 값이 없으면 "잠시". */
export function formatWait(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "잠시";
  return seconds < 60 ? `${Math.ceil(seconds)}초` : `${Math.ceil(seconds / 60)}분`;
}

const tooMany = (f: Failure) => `시도 횟수가 많습니다. ${formatWait(f.retryAfter)} 뒤에 다시 시도해 주세요.`;
const NETWORK = "네트워크 연결을 확인한 뒤 다시 시도해 주세요.";
const BUSY = "지금 접속이 몰려 있습니다. 잠시 후 다시 시도해 주세요.";
const GENERIC = "처리하지 못했습니다. 잠시 후 다시 시도해 주세요.";
const SESSION_EXPIRED = "로그인 시간이 지났습니다. 처음부터 다시 로그인해 주세요.";

/** 공통 처리. 해당하지 않으면 null. */
function common(f: Failure): string | null {
  if (f.status === 0) return NETWORK;
  if (f.status === 429) return tooMany(f);
  if (f.status === 503) return BUSY;
  return null;
}

export function studentLoginFailureMessage(f: Failure): string {
  if (f.status === 401) return "코드를 다시 확인해 주세요.";
  return common(f) ?? GENERIC;
}

export function teacherPasswordFailureMessage(f: Failure): string {
  if (f.status === 401) return "이메일 또는 비밀번호를 확인해 주세요.";
  return common(f) ?? GENERIC;
}

export function totpFailureMessage(f: Failure): string {
  if (f.status === 401 && f.code === "invalid_totp") return "인증 코드를 다시 확인해 주세요.";
  if (f.status === 401 || f.status === 403) return SESSION_EXPIRED;
  return common(f) ?? GENERIC;
}

export function setupFailureMessage(f: Failure): string {
  if (f.code === "invalid_password" && f.message) return f.message;
  if (f.code === "invalid_totp") return "인증 코드를 다시 확인해 주세요.";
  if (f.code === "invalid_credentials") return f.message ?? "임시 비밀번호가 만료되었습니다. 관리자에게 다시 발급을 요청해 주세요.";
  if (f.status === 409) return "등록 정보가 바뀌었습니다. 새 QR 코드로 인증 앱을 다시 등록해 주세요.";
  if (f.status === 401 || f.status === 403) return SESSION_EXPIRED;
  return common(f) ?? GENERIC;
}
