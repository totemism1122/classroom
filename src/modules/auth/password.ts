import { randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type { Algorithm, Version } from "@node-rs/argon2";
import { HttpError } from "@/lib/errors";
import { createGate } from "./hash-gate";
import { HASH_CONCURRENCY, HASH_QUEUE } from "./rate-limit";

// 교사 비밀번호: 학생 코드(ADR 0008, 고정 salt)와 달리 표준 Argon2id + per-hash salt.
// 매개변수는 학생 코드와 같다(메모리 19MiB, 2회, 병렬 1). 검증은 해시 문자열에 담긴 값을 따른다.
const ARGON2ID = 2 as Algorithm; // Algorithm.Argon2id (ambient const enum이라 숫자로 쓴다)
const VERSION_0X13 = 1 as Version; // Version.V0x13 (19)
const ARGON2_PARAMS = { algorithm: ARGON2ID, version: VERSION_0X13, memoryCost: 19456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

/**
 * Argon2id 동시 실행 상한(ADR 0012의 메모리 한계). 학생 로그인의 게이트와는 따로 두지만 같은 상수를 쓴다.
 * 비밀번호 해시·검증은 모두 이 게이트를 거친다.
 */
export const passwordGate = createGate(HASH_CONCURRENCY, HASH_QUEUE);

export const hashPassword = (password: string): Promise<string> => passwordGate.run(() => hash(password, ARGON2_PARAMS));

/** 해시가 깨져 있거나 형식이 틀리면 throw하지 않고 false */
export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  try {
    return await passwordGate.run(() => verify(passwordHash, password));
  } catch (error) {
    // 게이트가 가득 찬 503은 그대로 올린다. 그 밖의(해시 형식 오류 등) 실패는 불일치로 본다.
    if (error instanceof HttpError) throw error;
    return false;
  }
}

export type PasswordCheck = { ok: true } | { ok: false; message: string };

/** 새 비밀번호 정책: 12자 이상 256자 이하(코드 포인트), NUL 없음, 공백뿐이면 안 됨. 임시 비밀번호와 달라야 한다는 검사는 해시를 아는 쪽이 한다. */
export function validateNewPassword(password: string): PasswordCheck {
  const length = [...password].length;
  if (length < MIN_PASSWORD_LENGTH) return { ok: false, message: `비밀번호는 ${MIN_PASSWORD_LENGTH}자 이상이어야 합니다.` };
  if (length > MAX_PASSWORD_LENGTH) return { ok: false, message: `비밀번호는 ${MAX_PASSWORD_LENGTH}자 이하여야 합니다.` };
  if (password.includes("\u0000")) return { ok: false, message: "사용할 수 없는 문자가 들어 있습니다." };
  if (password.trim() === "") return { ok: false, message: "공백만으로는 비밀번호를 만들 수 없습니다." };
  return { ok: true };
}

// 혼동하기 쉬운 글자(0 O 1 l I, 그리고 L o)를 뺀 55자: 대문자 23 + 소문자 24 + 숫자 8.
// 값을 문자열 리터럴로 적으면 비밀 탐지기(gitleaks)가 비밀번호로 오인하므로 범위에서 조합한다.
const range = (from: string, to: string): string[] =>
  Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => String.fromCharCode(from.charCodeAt(0) + i));
export const TEMP_PASSWORD_ALPHABET = [...range("A", "Z"), ...range("a", "z"), ...range("2", "9")]
  .filter((c) => !"ILOlo".includes(c))
  .join("");
export const TEMP_PASSWORD_LENGTH = 16;
// 거부 표집: 바이트 0~219(=55*4)만 쓰고 나머지는 버려 나머지 연산 편향을 없앤다.
const ACCEPT_BELOW = 256 - (256 % TEMP_PASSWORD_ALPHABET.length);

/** 임시 비밀번호 16자(CSPRNG). 응답에 한 번 싣는 용도이며 어디에도 저장·기록하지 않는다. */
export function generateTempPassword(): string {
  let out = "";
  while (out.length < TEMP_PASSWORD_LENGTH) {
    for (const byte of randomBytes(TEMP_PASSWORD_LENGTH * 2)) {
      if (byte >= ACCEPT_BELOW) continue;
      out += TEMP_PASSWORD_ALPHABET[byte % TEMP_PASSWORD_ALPHABET.length];
      if (out.length === TEMP_PASSWORD_LENGTH) break;
    }
  }
  return out;
}
