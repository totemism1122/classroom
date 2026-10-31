import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { now } from "@/lib/time";
import { record } from "@/modules/audit";
import { noteDuplicateSessions, type NoticeStudent } from "./duplicate-session";
import { createSession, revokeAllForStudent, revokeSession, type CreatedSession } from "./session";

// "이 기기 기억" 토큰 (ADR 0006, 0013). 학생 전용이다: 모든 함수가 studentId만 받으므로 교사 세션에는 발급할 수 없다.
// 쿠키 값은 `<selector>.<validator>`. DB에는 selector와 SHA-256(validator)만 둔다.
// HTTP 처리(Origin·본문·Set-Cookie)는 app/api/auth/remember·student·logout 라우트가 맡는다.

export const REMEMBER_COOKIE = "__Host-classroom_remember";

const DAY_MS = 24 * 3600_000;
/** 마지막 사용(회전)으로부터 이 기간이 지나면 만료. 쓸 때마다 연장된다. */
export const REMEMBER_IDLE_MS = 30 * DAY_MS;
/** 발급으로부터의 절대 만료. 연장되지 않는다. */
export const REMEMBER_HARD_MS = 90 * DAY_MS;
export const REMEMBER_MAX_DEVICES = 3;
/** 마지막 회전 뒤 이 시간 안의 구 validator는 같은 기기의 동시 요청으로 본다. */
export const REMEMBER_ROTATION_GRACE_MS = 30_000;

const COOKIE_PATTERN = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/; // 16바이트 · 32바이트의 base64url

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function equalHashes(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export type RememberCookie = { value: string; maxAgeSeconds: number };

export function rememberCookieHeader({ value, maxAgeSeconds }: RememberCookie): string {
  return [`${REMEMBER_COOKIE}=${value}`, `Max-Age=${maxAgeSeconds}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}

export function clearedRememberCookie(): string {
  return [`${REMEMBER_COOKIE}=`, "Max-Age=0", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"].join("; ");
}

export function parseRememberCookie(value: string | undefined): { selector: string; validator: string } | undefined {
  const match = value === undefined ? null : COOKIE_PATTERN.exec(value);
  return match ? { selector: match[1], validator: match[2] } : undefined;
}

const cookieFor = (selector: string, validator: string, expiresAt: Date, at: Date): RememberCookie => ({
  value: `${selector}.${validator}`,
  maxAgeSeconds: Math.max(1, Math.ceil((expiresAt.getTime() - at.getTime()) / 1000)),
});

const newValidator = () => randomBytes(32).toString("base64url");

export type IssueInput = { studentId: string; deviceLabel: string; at: Date };

/**
 * 학생에게 새 토큰을 발급한다. 호출한 쪽의 트랜잭션 안에서 쓴다(로그인 성공과 함께 커밋되거나 되돌려진다).
 * 강좌가 remember_enabled=false면 null. 유효 토큰이 이미 3개면 가장 오래 쓰지 않은 것을 폐기한다
 * (last_used_at, 없으면 발급 시각 = hard_expires_at − 90일).
 */
export async function issueRemember(tx: Prisma.TransactionClient, input: IssueInput): Promise<RememberCookie | null> {
  const { studentId, deviceLabel, at } = input;
  // 같은 학생의 동시 발급이 서로의 개수를 보지 못해 4개가 되지 않도록 학생 행을 잠근다.
  // FOR UPDATE가 아니라 FOR NO KEY UPDATE다: 세션·알림 INSERT의 외래키 검사가 잡는 KEY SHARE와 충돌하지 않아야
  // 같은 학생의 동시 로그인에서 교착(40P01)이 나지 않는다 (ADR 0013 '잠금').
  await tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId}::uuid FOR NO KEY UPDATE`;
  const student = await tx.student.findUnique({ where: { id: studentId }, select: { course: { select: { rememberEnabled: true } } } });
  if (!student?.course.rememberEnabled) return null;

  const live = await tx.rememberToken.findMany({
    where: { studentId, revokedAt: null, expiresAt: { gt: at }, hardExpiresAt: { gt: at } },
    select: { id: true, lastUsedAt: true, hardExpiresAt: true },
  });
  const overflow = live.length - (REMEMBER_MAX_DEVICES - 1);
  if (overflow > 0) {
    const lastActivity = (t: (typeof live)[number]) => (t.lastUsedAt ?? new Date(t.hardExpiresAt.getTime() - REMEMBER_HARD_MS)).getTime();
    const stale = live.sort((a, b) => lastActivity(a) - lastActivity(b)).slice(0, overflow);
    await tx.rememberToken.updateMany({ where: { id: { in: stale.map((t) => t.id) } }, data: { revokedAt: at } });
  }

  const selector = randomBytes(16).toString("base64url");
  const validator = newValidator();
  const expiresAt = new Date(at.getTime() + REMEMBER_IDLE_MS);
  await tx.rememberToken.create({
    data: {
      studentId,
      selector,
      validatorHash: sha256(validator),
      deviceLabel,
      expiresAt,
      hardExpiresAt: new Date(at.getTime() + REMEMBER_HARD_MS),
    },
  });
  return cookieFor(selector, validator, expiresAt, at);
}

/** 학생의 유효한 remember 토큰을 모두 폐기한다 (도난 감지, 코드 재발급 #7). 폐기한 수를 돌려준다. */
export async function revokeAllRememberForStudent(
  studentId: string,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "rememberToken"> = db,
): Promise<number> {
  const { count } = await client.rememberToken.updateMany({ where: { studentId, revokedAt: null }, data: { revokedAt: at } });
  return count;
}

/** 강좌 학생 전체의 유효한 remember 토큰을 폐기한다 (강좌의 자동 로그인 끄기). 이미 열린 세션은 건드리지 않는다. 폐기한 수를 돌려준다. */
export async function revokeAllRememberForCourse(
  courseId: string,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "rememberToken"> = db,
): Promise<number> {
  const { count } = await client.rememberToken.updateMany({ where: { student: { courseId }, revokedAt: null }, data: { revokedAt: at } });
  return count;
}

/**
 * 쿠키의 토큰(그 기기)만 폐기한다 (로그아웃, 코드 로그인). 현재 또는 직전 validator가 맞을 때만 폐기한다.
 * 이 경로는 도난 판정을 하지 않는다: 틀린 값으로 부르면 아무것도 하지 않는다. 폐기했으면 true.
 */
export async function revokeRememberByCookie(
  value: string | undefined,
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "rememberToken"> = db,
): Promise<boolean> {
  const parsed = parseRememberCookie(value);
  if (!parsed) return false;
  const row = await client.rememberToken.findUnique({
    where: { selector: parsed.selector },
    select: { id: true, validatorHash: true, prevValidatorHash: true },
  });
  if (!row) return false;
  const presented = sha256(parsed.validator);
  const isCurrent = equalHashes(presented, row.validatorHash);
  const isPrev = row.prevValidatorHash !== null && equalHashes(presented, row.prevValidatorHash);
  if (!isCurrent && !isPrev) return false;
  const { count } = await client.rememberToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: at } });
  return count === 1;
}

export type RememberRejection =
  | "malformed"
  | "unknown"
  | "revoked"
  | "expired"
  | "inactive"
  | "disabled"
  | "mismatch"
  /** 마지막 회전 뒤 30초 안의 불일치(직전 값이 아니거나 재확인에서 바뀐 경우). 브라우저의 최신 쿠키를 지우지 않도록 쿠키 삭제를 내려주지 않는다. */
  | "concurrent"
  | "theft";

export type RememberLoginInput = {
  /** remember 쿠키 값 그대로 (없으면 undefined) */
  cookie: string | undefined;
  /** 감사 기록용 기기 요약 (summarizeUserAgent의 결과) */
  deviceSummary: string;
  /** 요청에 실려 온 기존 세션 토큰. 성공하면 폐기한다(세션 고정 방지). */
  previousSessionToken: string | undefined;
  at: Date;
};

export type RememberLoginResult =
  | {
      kind: "ok";
      courseId: string;
      session: CreatedSession;
      /** 회전해서 새로 내려줄 쿠키. 30초 유예로 들어온 동시 요청이면 null (먼저 끝난 요청이 새 쿠키를 줬다). */
      rotated: RememberCookie | null;
    }
  | { kind: "rejected"; reason: RememberRejection };

const rejected = (reason: RememberRejection): RememberLoginResult => ({ kind: "rejected", reason });

type TokenRow = NonNullable<Awaited<ReturnType<typeof findToken>>>;

const findToken = (selector: string) =>
  db.rememberToken.findUnique({
    where: { selector },
    select: {
      id: true,
      studentId: true,
      validatorHash: true,
      prevValidatorHash: true,
      lastUsedAt: true,
      expiresAt: true,
      hardExpiresAt: true,
      revokedAt: true,
      student: {
        select: {
          status: true,
          courseId: true,
          number: true,
          name: true,
          course: { select: { teacherId: true, rememberEnabled: true } },
        },
      },
    },
  });

const noticeStudent = (row: TokenRow): NoticeStudent => ({
  id: row.studentId,
  courseId: row.student.courseId,
  number: row.student.number,
  name: row.student.name,
  teacherId: row.student.course.teacherId,
});

// 새 세션 발급, 기존 세션 폐기, 감사, 중복 세션 알림. 회전과 유예 경로가 같은 트랜잭션 안에서 쓴다.
async function startSession(tx: Prisma.TransactionClient, row: TokenRow, input: RememberLoginInput): Promise<CreatedSession> {
  if (input.previousSessionToken) await revokeSession(input.previousSessionToken, input.at, tx);
  const session = await createSession({ studentId: row.studentId }, input.at, tx);
  await record(
    {
      actorType: "student",
      actorId: row.studentId,
      courseId: row.student.courseId,
      action: "student.remember.login",
      meta: { ua: input.deviceSummary },
    },
    tx,
  );
  await noteDuplicateSessions(tx, noticeStudent(row), input.at);
  return session;
}

// 현재 validator가 맞을 때: 조건부 갱신으로 하나의 요청만 회전에 성공한다. 지면 null (호출한 쪽이 다시 읽어 판정한다).
async function rotate(row: TokenRow, selector: string, input: RememberLoginInput): Promise<RememberLoginResult | null> {
  const { at } = input;
  const validator = newValidator();
  const expiresAt = new Date(Math.min(at.getTime() + REMEMBER_IDLE_MS, row.hardExpiresAt.getTime()));
  return db.$transaction(async (tx) => {
    const { count } = await tx.rememberToken.updateMany({
      where: { id: row.id, validatorHash: row.validatorHash, revokedAt: null },
      data: { validatorHash: sha256(validator), prevValidatorHash: row.validatorHash, lastUsedAt: at, expiresAt },
    });
    if (count !== 1) return null;
    const session = await startSession(tx, row, input);
    return { kind: "ok", courseId: row.student.courseId, session, rotated: cookieFor(selector, validator, expiresAt, at) } as const;
  });
}

// 현재 validator가 아닌 값이 왔을 때 (직전 값이든, 더 오래된 값이든, 아예 틀린 값이든):
// - 마지막 회전 뒤 30초 안이면 같은 기기의 동시 요청으로 본다. 직전 값이면 회전 없이 세션만 발급하고, 그 밖의 값은 401만 돌려준다.
// - 그 밖에는(회전한 적 없는 토큰 포함) 도난으로 보고 학생의 remember 토큰·세션을 모두 폐기하고 교사에게 알린다.
async function reuse(row: TokenRow, isPrev: boolean, input: RememberLoginInput): Promise<RememberLoginResult> {
  const { at } = input;
  if (row.lastUsedAt && at.getTime() - row.lastUsedAt.getTime() <= REMEMBER_ROTATION_GRACE_MS) {
    return isPrev ? graceSession(row, input) : rejected("concurrent");
  }
  return theft(row, input);
}

// 유예 경로: 읽은 뒤 폐기가 끼어들 수 있으므로 트랜잭션 안에서 토큰 행을 잠그고 다시 확인한다.
// 폐기되지 않았고 직전 값이 그대로일 때만 세션을 발급한다. 폐기 트랜잭션이 먼저 커밋되면 여기서 보인다.
async function graceSession(row: TokenRow, input: RememberLoginInput): Promise<RememberLoginResult> {
  return db.$transaction(async (tx): Promise<RememberLoginResult> => {
    const [current] = await tx.$queryRaw<{ revoked_at: Date | null; prev_validator_hash: string | null }[]>`
      SELECT revoked_at, prev_validator_hash FROM remember_tokens WHERE id = ${row.id}::uuid FOR NO KEY UPDATE`;
    if (!current || current.revoked_at) return rejected("revoked");
    if (current.prev_validator_hash !== row.prevValidatorHash) return rejected("concurrent");
    const session = await startSession(tx, row, input);
    return { kind: "ok", courseId: row.student.courseId, session, rotated: null };
  });
}

async function theft(row: TokenRow, input: RememberLoginInput): Promise<RememberLoginResult> {
  const { at } = input;
  await db.$transaction(async (tx) => {
    // 동시에 들어온 다른 재사용 요청이 먼저 처리했다면 폐기한 수가 0이다. 알림·감사는 한 번만 남긴다.
    if ((await revokeAllRememberForStudent(row.studentId, at, tx)) === 0) return;
    await revokeAllForStudent(row.studentId, at, tx);
    await tx.notification.create({
      data: {
        teacherId: row.student.course.teacherId,
        courseId: row.student.courseId,
        studentId: row.studentId,
        kind: "remember_reuse",
        body: `${row.student.number}번${row.student.name ? ` ${row.student.name}` : ""} 학생의 '이 기기 기억' 쿠키가 폐기되었거나 이미 바뀐 값으로 다시 쓰였습니다. 쿠키 도난이 의심되어 이 학생의 기억된 기기와 로그인을 모두 해제했습니다.`,
      },
    });
    await record(
      {
        actorType: "student",
        actorId: row.studentId,
        courseId: row.student.courseId,
        action: "student.remember.reuse",
        meta: { ua: input.deviceSummary },
      },
      tx,
    );
  });
  return rejected("theft");
}

/**
 * remember 쿠키로 새 세션을 발급한다 (ADR 0013). 순서: 형식 → selector 조회 → 폐기·만료·inactive·강좌 OFF → validator 판정.
 * 현재 값이면 회전, 현재 값이 아니면 재사용이다(reuse: 30초 유예 또는 도난 처리).
 */
export async function loginWithRemember(input: RememberLoginInput): Promise<RememberLoginResult> {
  const parsed = parseRememberCookie(input.cookie);
  if (!parsed) return rejected("malformed");
  const presented = sha256(parsed.validator);

  // 회전 경쟁에서 지면 다시 읽는다. 이긴 쪽이 validator를 바꿨으므로 두 번째 판정에서는 구 validator(prev)로 보인다.
  for (let pass = 0; pass < 2; pass++) {
    const row = await findToken(parsed.selector);
    if (!row) return rejected("unknown");
    if (row.revokedAt) return rejected("revoked");
    if (row.expiresAt <= input.at || row.hardExpiresAt <= input.at) return rejected("expired");
    if (row.student.status !== "active") return rejected("inactive");
    // 강좌 OFF면 401이고 라우트가 쿠키도 지운다(의도). 토큰은 폐기하지 않지만, 강좌를 다시 켜도 지워진 쿠키는 브라우저에 돌아오지 않는다.
    if (!row.student.course.rememberEnabled) return rejected("disabled");

    const isCurrent = equalHashes(presented, row.validatorHash);
    const isPrev = row.prevValidatorHash !== null && equalHashes(presented, row.prevValidatorHash);
    if (isCurrent) {
      const result = await rotate(row, parsed.selector, input);
      if (result) return result;
    } else {
      return reuse(row, isPrev, input);
    }
  }
  // 도달하지 않는다: 회전에서 졌다는 것은 이긴 쪽이 validator를 새 난수로 바꿨다는 뜻이라, 두 번째 판정에서는 현재 값과 일치할 수 없다.
  // 타입 완결성을 위한 안전한 기본값(거부)이다.
  return rejected("mismatch");
}
