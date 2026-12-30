import { randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { studentLabel } from "@/lib/format";
import { now } from "@/lib/time";
import { record } from "@/modules/audit";
import { lockCourse, lockStudents } from "@/modules/courses/scope";
import { clearedCookieHeader, cookieHeader } from "./cookie";
import { constantTimeEqual, sha256Hex } from "./crypto";
import { noteDuplicateSessions, type NoticeStudent } from "./duplicate-session";
import { linkedMembers } from "./linked";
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

export type RememberCookie = { value: string; maxAgeSeconds: number };

export function rememberCookieHeader({ value, maxAgeSeconds }: RememberCookie): string {
  return cookieHeader(REMEMBER_COOKIE, value, maxAgeSeconds);
}

export function clearedRememberCookie(): string {
  return clearedCookieHeader(REMEMBER_COOKIE);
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

/** 묶인 과목이 있으면 그 강좌가 모두 자동 로그인을 허용해야 한다(ADR 0038 5절). 본인 강좌의 허용 여부는 부르는 쪽이 본다. */
async function linkedCoursesAllowRemember(studentId: string, client: Pick<Prisma.TransactionClient, "studentLinkMember" | "course"> = db): Promise<boolean> {
  const others = await linkedMembers(studentId, client);
  return others.length === 0 || (await client.course.count({ where: { id: { in: others.map((m) => m.courseId) }, rememberEnabled: false } })) === 0;
}

/**
 * 학생에게 새 토큰을 발급한다. 호출한 쪽의 트랜잭션 안에서 쓴다(로그인 성공과 함께 커밋되거나 되돌려진다).
 * 강좌(묶인 강좌 하나라도)가 remember_enabled=false면 null. 유효 토큰이 이미 3개면 가장 오래 쓰지 않은 것을 폐기한다
 * (last_used_at, 없으면 발급 시각 = hard_expires_at − 90일).
 */
export async function issueRemember(tx: Prisma.TransactionClient, input: IssueInput): Promise<RememberCookie | null> {
  const { studentId, deviceLabel, at } = input;
  // 같은 학생의 동시 발급이 서로의 개수를 보지 못해 4개가 되지 않도록 학생 행을 잠근다.
  // FOR UPDATE가 아니라 FOR NO KEY UPDATE다: 세션·알림 INSERT의 외래키 검사가 잡는 KEY SHARE와 충돌하지 않아야
  // 같은 학생의 동시 로그인에서 교착(40P01)이 나지 않는다 (ADR 0013 '잠금').
  await tx.$queryRaw`SELECT id FROM students WHERE id = ${studentId}::uuid FOR NO KEY UPDATE`;
  const student = await tx.student.findUnique({ where: { id: studentId }, select: { course: { select: { rememberEnabled: true } } } });
  if (!student?.course.rememberEnabled || !(await linkedCoursesAllowRemember(studentId, tx))) return null;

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
      validatorHash: sha256Hex(validator),
      deviceLabel,
      expiresAt,
      hardExpiresAt: new Date(at.getTime() + REMEMBER_HARD_MS),
    },
  });
  return cookieFor(selector, validator, expiresAt, at);
}

/** 학생(들)의 유효한 remember 토큰을 모두 폐기한다 (도난 감지, 코드 재발급 #7). 폐기한 수를 돌려준다. */
export async function revokeAllRememberForStudent(
  studentId: string | string[],
  at: Date = now(),
  client: Pick<Prisma.TransactionClient, "rememberToken"> = db,
): Promise<number> {
  const { count } = await client.rememberToken.updateMany({ where: { studentId: { in: [studentId].flat() }, revokedAt: null }, data: { revokedAt: at } });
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
  const presented = sha256Hex(parsed.validator);
  const isCurrent = constantTimeEqual(presented, row.validatorHash);
  const isPrev = row.prevValidatorHash !== null && constantTimeEqual(presented, row.prevValidatorHash);
  if (!isCurrent && !isPrev) return false;
  const { count } = await client.rememberToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: at } });
  return count === 1;
}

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
  | {
      kind: "rejected";
      /**
       * 응답에서 remember 쿠키를 지울지. 거부 사유(도난·만료·불일치 …)는 구분하지 않고 응답에도 싣지 않는다.
       * 마지막 회전 뒤 30초 안의 불일치(직전 값이 아니거나 재확인에서 바뀐 경우)만 false다: 같은 기기의 다른 요청이 새 쿠키를 이미 줬을 수 있어 브라우저의 최신 쿠키를 지우지 않는다.
       */
      clearCookie: boolean;
    };

const rejected = (clearCookie = true): RememberLoginResult => ({ kind: "rejected", clearCookie });
const rejectedKeepingCookie = () => rejected(false);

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
      data: { validatorHash: sha256Hex(validator), prevValidatorHash: row.validatorHash, lastUsedAt: at, expiresAt },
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
    return isPrev ? graceSession(row, input) : rejectedKeepingCookie();
  }
  return theft(row, input);
}

// 유예 경로: 읽은 뒤 폐기가 끼어들 수 있으므로 트랜잭션 안에서 토큰 행을 잠그고 다시 확인한다.
// 폐기되지 않았고 직전 값이 그대로일 때만 세션을 발급한다. 폐기 트랜잭션이 먼저 커밋되면 여기서 보인다.
async function graceSession(row: TokenRow, input: RememberLoginInput): Promise<RememberLoginResult> {
  return db.$transaction(async (tx): Promise<RememberLoginResult> => {
    const [current] = await tx.$queryRaw<{ revoked_at: Date | null; prev_validator_hash: string | null }[]>`
      SELECT revoked_at, prev_validator_hash FROM remember_tokens WHERE id = ${row.id}::uuid FOR NO KEY UPDATE`;
    if (!current || current.revoked_at) return rejected();
    if (current.prev_validator_hash !== row.prevValidatorHash) return rejectedKeepingCookie();
    const session = await startSession(tx, row, input);
    return { kind: "ok", courseId: row.student.courseId, session, rotated: null };
  });
}

// ADR 0038 4절의 잠금 순서(강좌 → 묶음의 학생 전부 → 구성원 다시 읽기 → 토큰 → 세션). 묶음이 그 사이 바뀌었으면 null.
async function lockOwnGroup(tx: Prisma.TransactionClient, row: TokenRow): Promise<string[] | null> {
  const before = await linkedMembers(row.studentId, tx);
  await lockCourse(tx, row.student.courseId, ...before.map((m) => m.courseId));
  const ids = [row.studentId, ...before.map((m) => m.studentId)];
  await lockStudents(tx, ids);
  return JSON.stringify(await linkedMembers(row.studentId, tx)) === JSON.stringify(before) ? ids : null;
}

// 도난 처리. 코드 하나로 묶인 과목이 모두 열리므로 묶음 전체의 remember·세션을 끊는다.
async function theft(row: TokenRow, input: RememberLoginInput): Promise<RememberLoginResult> {
  const { at } = input;
  const revoke = async (tx: Prisma.TransactionClient, ids: string[], note = "") => {
    // 동시에 들어온 다른 재사용 요청이 먼저 처리했다면 폐기한 수가 0이다. 알림·감사는 한 번만 남긴다.
    if ((await revokeAllRememberForStudent(ids, at, tx)) === 0) return;
    await revokeAllForStudent(ids, at, tx);
    await tx.notification.create({
      data: {
        teacherId: row.student.course.teacherId,
        courseId: row.student.courseId,
        studentId: row.studentId,
        kind: "remember_reuse",
        body: `${studentLabel(row.student)} 학생의 '이 기기 기억' 쿠키가 폐기되었거나 이미 바뀐 값으로 다시 쓰였습니다. 쿠키 도난이 의심되어 이 학생의 기억된 기기와 로그인을 모두 해제했습니다.${ids.length > 1 ? " 묶인 다른 과목의 것도 해제했습니다." : note}`,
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
  };
  // 잠그는 사이 묶음이 바뀌는 드문 경우는 처음부터 다시 한다.
  for (let attempt = 0; attempt < 3; attempt++) {
    const done = await db.$transaction(async (tx) => {
      const ids = await lockOwnGroup(tx, row);
      if (ids) await revoke(tx, ids);
      return ids !== null;
    });
    if (done) return rejected();
  }
  // 끝내 묶음을 잠그지 못해도 도난당한 학생의 것은 남기지 않는다. 409와 별도의 트랜잭션이라 되돌려지지 않는다.
  await db.$transaction(async (tx) => {
    await lockStudents(tx, [row.studentId]);
    await revoke(tx, [row.studentId], " 묶음이 바뀌는 중이라 묶인 다른 과목은 해제하지 못했습니다. 묶인 과목의 코드도 함께 다시 발급해 주세요.");
  });
  throw new HttpError(409, "잠시 후 다시 시도해 주세요.");
}

/**
 * remember 쿠키로 새 세션을 발급한다 (ADR 0013). 순서: 형식 → selector 조회 → 폐기·만료·inactive·강좌 OFF → validator 판정.
 * 현재 값이면 회전, 현재 값이 아니면 재사용이다(reuse: 30초 유예 또는 도난 처리).
 */
export async function loginWithRemember(input: RememberLoginInput): Promise<RememberLoginResult> {
  const parsed = parseRememberCookie(input.cookie);
  if (!parsed) return rejected();
  const presented = sha256Hex(parsed.validator);

  // 회전 경쟁에서 지면 다시 읽는다. 이긴 쪽이 validator를 바꿨으므로 두 번째 판정에서는 구 validator(prev)로 보인다.
  for (let pass = 0; pass < 2; pass++) {
    const row = await findToken(parsed.selector);
    if (!row) return rejected();
    if (row.revokedAt) return rejected();
    if (row.expiresAt <= input.at || row.hardExpiresAt <= input.at) return rejected();
    if (row.student.status !== "active") return rejected();
    // 강좌 OFF면 401이고 라우트가 쿠키도 지운다(의도). 토큰은 폐기하지 않지만, 강좌를 다시 켜도 지워진 쿠키는 브라우저에 돌아오지 않는다.
    if (!row.student.course.rememberEnabled || !(await linkedCoursesAllowRemember(row.studentId))) return rejected();

    const isCurrent = constantTimeEqual(presented, row.validatorHash);
    const isPrev = row.prevValidatorHash !== null && constantTimeEqual(presented, row.prevValidatorHash);
    if (isCurrent) {
      const result = await rotate(row, parsed.selector, input);
      if (result) return result;
    } else {
      return reuse(row, isPrev, input);
    }
  }
  // 도달하지 않는다: 회전에서 졌다는 것은 이긴 쪽이 validator를 새 난수로 바꿨다는 뜻이라, 두 번째 판정에서는 현재 값과 일치할 수 없다.
  // 타입 완결성을 위한 안전한 기본값(거부)이다.
  return rejected();
}
