import { randomBytes } from "node:crypto";
import { hash } from "@node-rs/argon2";
import type { Algorithm, Version } from "@node-rs/argon2";
import { CODE_ALPHABET, CODE_LENGTH } from "./code-format";

export { CODE_ALPHABET, CODE_LENGTH, isWellFormedCode, normalizeCode } from "./code-format";

// 거부 표집: 바이트 0~247(=31*8)만 쓰고 248~255는 버려 나머지 연산 편향을 없앤다.
const ACCEPT_BELOW = 256 - (256 % CODE_ALPHABET.length);

export function generateCode(): string {
  let code = "";
  while (code.length < CODE_LENGTH) {
    for (const byte of randomBytes(CODE_LENGTH * 2)) {
      if (byte >= ACCEPT_BELOW) continue;
      code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (code.length === CODE_LENGTH) break;
    }
  }
  return code;
}

// ADR 0008: 같은 코드는 항상 같은 해시가 되도록 salt를 고정한다. 비밀은 CODE_PEPPER(secret)가 맡는다.
// 값을 바꾸면 기존 해시가 모두 무효가 되므로(전 학생 재발급) 해시를 정하는 값은 라이브러리 기본값에 기대지 않고
// 전부 명시하고, 고정값 테스트(tests/unit/auth-code.test.ts)로 묶는다.
// Algorithm·Version은 ambient const enum이라(isolatedModules) 숫자로 쓰고 타입으로만 맞춘다.
const ARGON2ID = 2 as Algorithm; // Algorithm.Argon2id
const VERSION_0X13 = 1 as Version; // Version.V0x13 (19)
const FIXED_SALT = Buffer.from("classroom:student-code:v1", "utf8");
const ARGON2_PARAMS = {
  algorithm: ARGON2ID,
  version: VERSION_0X13,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;
export const MIN_PEPPER_BYTES = 32;

export async function hashCode(code: string): Promise<string> {
  const pepper = process.env.CODE_PEPPER;
  if (!pepper) throw new Error("CODE_PEPPER 환경변수가 설정되어 있지 않습니다.");
  const secret = Buffer.from(pepper, "utf8");
  if (secret.length < MIN_PEPPER_BYTES) {
    throw new Error(`CODE_PEPPER는 ${MIN_PEPPER_BYTES}바이트 이상이어야 합니다.`);
  }
  return hash(code, { ...ARGON2_PARAMS, salt: FIXED_SALT, secret });
}
