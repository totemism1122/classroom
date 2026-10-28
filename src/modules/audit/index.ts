import type { Prisma } from "@/generated/prisma/client";
import type { ActorType } from "@/generated/prisma/enums";
import { db } from "@/lib/db";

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

// 방어 장치: meta 키 이름에 이 조각이 들어 있으면 비밀이 실릴 수 있다고 보고 거부한다.
// 소문자·영숫자만 남긴 키(studentCode → studentcode, new_password → newpassword)에 대해 부분 일치로 판정하므로
// 'code'가 들어간 키는 모두 막힌다. 오류 코드 등은 'reason'·'kind' 같은 다른 이름을 쓴다.
const SECRET_KEY_PARTS = ["code", "token", "password", "passwd", "secret", "pepper", "validator", "selector", "totp", "cookie", "authorization", "hash"];
const MAX_DEPTH = 8;

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SECRET_KEY_PARTS.some((part) => normalized.includes(part));
}

/** 값은 오류 메시지에 싣지 않고 키 경로만 알린다. */
export function assertNoSecrets(meta: unknown, path = "meta", depth = 0): void {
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

export async function record(event: AuditEvent): Promise<void> {
  assertNoSecrets(event.meta);
  await db.auditLog.create({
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
