import type { Prisma } from "@/generated/prisma/client";
import type { ActorType } from "@/generated/prisma/enums";
import { db } from "@/lib/db";
import { isWellFormedCode } from "@/modules/auth/code";

// 감사 로그. IP는 저장하지 않는다(ADR 0009, ARCHITECTURE 7절).

export type AuditEvent = {
  actorType: ActorType;
  /** student·teacher의 id. system이면 null */
  actorId: string | null;
  courseId?: string | null;
  /** 점(.)으로 구분한 행위 이름. 예: student.code_reissue */
  action: string;
  target?: string | null;
  meta?: Prisma.InputJsonObject;
};

// ---- 방어 장치: meta(와 target)에 비밀이 실리지 않게 한다 ----
//
// 1) 키 이름. camelCase·snake_case·kebab-case를 단어로 쪼개 소문자로 만든 뒤 "단어 단위"로 비교한다.
//    부분 문자열로 보지 않으므로 encoded·decoded·codeIssuedAt·statusCode·inputTokens 는 통과한다.
//    - SECRET_WORDS 중 하나가 단어로 들어 있으면 거부: token, password, secret, hash …
//      (복수형 tokens는 AI 사용량 같은 집계 이름이라 통과시킨다. 토큰 값 자체를 담는 키는 단수 token을 쓴다.)
//    - code 는 "키의 마지막 단어"일 때만 거부한다: code, newCode, student_code, loginCode.
//      그 앞 단어가 CODE_SAFE_QUALIFIERS(status, error …)면 값이 비밀이 아니므로 통과: statusCode, errorCode.
//      code 가 앞이나 가운데에 있는 키(codeIssuedAt, codeLength)는 코드 값이 아니라 그에 관한 정보이므로 통과.
// 2) 값. 문자열 값(중첩·배열 포함)과 target 에도 같은 검사를 한다.
//    - 학생 코드 형식: 공백·하이픈만 제거하고 대소문자는 바꾸지 않은 문자열 전체가 코드 알파벳(대문자+숫자) 8자일 때.
//      소문자가 하나라도 있으면 통과하므로 students·teachers 같은 영단어는 걸리지 않는다.
//      이 검사는 방어층일 뿐 비밀이 실리지 않음을 보장하지 않는다(소문자로 바꾼 코드 등은 못 잡는다).
//    - 토큰 형식: base64url 문자(A-Za-z0-9_-)가 43자 이상 이어진 구간(세션 토큰, SHA-256 hex 포함).
// 어느 쪽이든 오류에는 값이 아니라 키 경로만 싣는다.

const SECRET_WORDS = new Set([
  "token", "password", "passwords", "passwd", "passphrase", "secret", "secrets", "pepper", "validator", "selector",
  "otp", "cookie", "cookies", "authorization", "hash", "hashes",
  "key", "apikey", "credential", "credentials", "pin", "pwd", "codes",
]);
// code 바로 뒤에 이 단어가 오면 코드 값 자체를 담는 키로 본다: codeValue, codePlain
const CODE_VALUE_SUFFIXES = new Set(["value", "plain"]);
const CODE_SAFE_QUALIFIERS = new Set(["status", "error", "http", "response", "exit", "reason", "result", "country", "language", "zip", "postal"]);
const TOKEN_LIKE = /[A-Za-z0-9_-]{43,}/;
const MAX_DEPTH = 8;

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

function isSecretKey(key: string): boolean {
  const words = keyWords(key);
  if (words.some((w) => SECRET_WORDS.has(w))) return true;
  if (words.some((w, i) => w === "code" && CODE_VALUE_SUFFIXES.has(words[i + 1]))) return true;
  const last = words.length - 1;
  return words[last] === "code" && !(last > 0 && CODE_SAFE_QUALIFIERS.has(words[last - 1]));
}

function isSecretValue(value: string): boolean {
  return isWellFormedCode(value.replace(/[\s-]+/g, "")) || TOKEN_LIKE.test(value);
}

/** meta(또는 target 문자열)에 비밀로 보이는 키·값이 있으면 throw. 오류에는 값 없이 경로만 싣는다. */
export function assertNoSecrets(meta: unknown, path = "meta", depth = 0): void {
  if (typeof meta === "string") {
    if (isSecretValue(meta)) throw new Error(`audit ${path}에 비밀로 보이는 값이 있습니다`);
    return;
  }
  if (meta === null || typeof meta !== "object") return;
  if (depth > MAX_DEPTH) throw new Error(`audit meta가 너무 깊습니다: ${path}`);
  if (Array.isArray(meta)) {
    meta.forEach((item, i) => assertNoSecrets(item, `${path}[${i}]`, depth + 1));
    return;
  }
  for (const [key, value] of Object.entries(meta)) {
    const here = `${path}.${key}`;
    if (isSecretKey(key)) throw new Error(`audit meta에 비밀로 보이는 키가 있습니다: ${here}`);
    assertNoSecrets(value, here, depth + 1);
  }
}

/** client를 주면 그 트랜잭션 안에서 기록한다(호출한 쪽의 롤백과 함께 사라진다). */
export async function record(event: AuditEvent, client: Pick<Prisma.TransactionClient, "auditLog"> = db): Promise<void> {
  assertNoSecrets(event.meta);
  assertNoSecrets(event.target, "target");
  // createMany: create는 RETURNING *라 INSERT만 가진 계정(worker, ADR 0030)에서 거부된다.
  await client.auditLog.createMany({
    data: {
      actorType: event.actorType,
      actorId: event.actorId,
      courseId: event.courseId ?? null,
      action: event.action,
      target: event.target ?? null,
      meta: event.meta,
    },
  });
}
