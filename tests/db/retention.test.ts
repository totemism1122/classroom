import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { TRUST_ISSUE_RULE, bump, studentLimitTarget } from "@/modules/auth/rate-limit";
import { RETENTION_BATCH_SIZE, RETENTION_CRON, RETENTION_MAX_BATCHES, RETENTION_QUEUE, RETENTION_TZ, RETENTION_TARGETS, pruneRetention, startRetention } from "../../worker/src/retention";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 보존 정리 잡(ADR 0023 4절, 이슈 148): 경계, 읽지 않은 알림, 배치 나눔, audit.prune, 일정 값.
const DAY = 86_400_000;
const NOW = new Date("2027-06-10T03:30:00.000Z");
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);

let world: World;

beforeAll(async () => {
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  await resetRuntime();
});

const audit = (createdAt: Date, action = "test.old") => db.auditLog.create({ data: { createdAt, actorType: "system", action } });
const note = (data: { createdAt?: Date; readAt?: Date | null }) =>
  db.notification.create({ data: { teacherId: world.teacherA.id, kind: "duplicate_session", body: "본문", ...data } });
const pruneRows = () => db.auditLog.findMany({ where: { action: "audit.prune" } });

describe("보존 정리: 경계", () => {
  it("감사 기록은 365일을 넘긴 것만 지운다", async () => {
    const old = await audit(ago(365, 1));
    const edge = await audit(ago(365, -1)); // 365일보다 1ms 젊다
    const fresh = await audit(ago(1));
    await pruneRetention(NOW);
    const left = (await db.auditLog.findMany({ where: { action: "test.old" } })).map((r) => r.id);
    expect(left).not.toContain(old.id);
    expect(left).toEqual(expect.arrayContaining([edge.id, fresh.id]));
  });

  it("알림은 read_at이 90일을 넘긴 것만 지운다", async () => {
    const old = await note({ readAt: ago(90, 1) });
    const edge = await note({ readAt: ago(90, -1) });
    const fresh = await note({ readAt: ago(1) });
    await pruneRetention(NOW);
    const left = (await db.notification.findMany()).map((r) => r.id);
    expect(left).not.toContain(old.id);
    expect(left).toEqual(expect.arrayContaining([edge.id, fresh.id]));
  });

  it("읽지 않은 알림은 만든 지 365일을 넘긴 것만 지운다", async () => {
    const old = await note({ createdAt: ago(365, 1), readAt: null });
    const edge = await note({ createdAt: ago(365, -1), readAt: null });
    const result = await pruneRetention(NOW);
    expect(result).toMatchObject({ notifications: 0, unread_notifications: 1 });
    const left = (await db.notification.findMany()).map((r) => r.id);
    expect(left).not.toContain(old.id);
    expect(left).toContain(edge.id);
  });

  it("알림은 created_at이 아니라 read_at 기준이다(오래전 생겼어도 최근에 읽었으면 남는다)", async () => {
    const n = await note({ createdAt: ago(400), readAt: ago(2) });
    await pruneRetention(NOW);
    expect(await db.notification.findUnique({ where: { id: n.id } })).not.toBeNull();
  });
});

describe("보존 정리: 배치와 기록", () => {
  it("한 문장 배치 크기·최대 횟수만큼만 지우고 남은 행은 다음 실행에 지운다", async () => {
    for (let i = 0; i < 10; i++) await audit(ago(400 + i));
    const first = await pruneRetention(NOW, { batchSize: 2, maxBatches: 3 });
    expect(first.audit).toBe(6);
    expect(await db.auditLog.count({ where: { action: "test.old" } })).toBe(4);
    const second = await pruneRetention(NOW, { batchSize: 2, maxBatches: 3 });
    expect(second.audit).toBe(4);
    expect(await db.auditLog.count({ where: { action: "test.old" } })).toBe(0);
  });

  it("지운 행이 있으면 audit.prune을 하나만 남긴다(행위자 system, 강좌 없음, 대상 이름이 키인 meta)", async () => {
    await audit(ago(400));
    await audit(ago(401));
    await note({ readAt: ago(100) });
    await pruneRetention(NOW);
    const rows = await pruneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: "system", actorId: null, courseId: null, meta: { audit: 2, notifications: 1, unread_notifications: 0, sessions: 0, remember_tokens: 0, login_attempts: 0, ai_messages: 0, ai_threads: 0 } });
  });

  it("지운 행이 없으면 audit.prune을 남기지 않는다", async () => {
    await audit(ago(1));
    const result = await pruneRetention(NOW);
    expect(result).toEqual({ audit: 0, notifications: 0, unread_notifications: 0, sessions: 0, remember_tokens: 0, login_attempts: 0, ai_messages: 0, ai_threads: 0 });
    expect(await pruneRows()).toHaveLength(0);
  });

  it("한 대상이 실패해도 나머지는 지우고, 그때까지 지운 수를 audit.prune에 남긴 뒤 실패로 끝난다", async () => {
    await audit(ago(400));
    for (let i = 0; i < 3; i++) await note({ readAt: ago(100 + i) });
    const t = await db.aiThread.create({ data: { courseId: world.courseA.id, studentId: world.studentA1.id, createdAt: ago(400) } });
    // 알림을 두 번 지운 뒤(마지막 한 건 차례) 실패시킨다.
    await db.$executeRawUnsafe(`CREATE FUNCTION fail_last_notification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF (SELECT count(*) FROM notifications) = 1 THEN RAISE EXCEPTION '시험 실패'; END IF; RETURN OLD; END $$`);
    await db.$executeRawUnsafe(`CREATE TRIGGER fail_last_notification BEFORE DELETE ON notifications FOR EACH ROW EXECUTE FUNCTION fail_last_notification()`);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(pruneRetention(NOW, { batchSize: 1 })).rejects.toThrow("notifications");
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
      await db.$executeRawUnsafe(`DROP FUNCTION fail_last_notification CASCADE`);
    }
    expect(await db.notification.count()).toBe(1);
    expect(await db.aiThread.findUnique({ where: { id: t.id } })).toBeNull(); // 실패한 대상 뒤의 대상도 지운다
    const rows = await pruneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toEqual({ audit: 1, notifications: 2, unread_notifications: 0, sessions: 0, remember_tokens: 0, login_attempts: 0, ai_messages: 0, ai_threads: 1 });
  });

  it("기본값: 한 문장 5,000행, 대상마다 최대 20회(ADR 0023 4절)", () => {
    expect(RETENTION_BATCH_SIZE).toBe(5_000);
    expect(RETENTION_MAX_BATCHES).toBe(20);
  });

  it("표·열 이름은 소문자와 밑줄뿐이다(SQL에 그대로 넣는 값이다)", () => {
    for (const target of RETENTION_TARGETS) {
      const names = "ownerFunction" in target ? [target.ownerFunction] : "staleFunction" in target ? [target.staleFunction] : [target.table, ...target.columns];
      for (const name of names) expect(name).toMatch(/^[a-z_]+$/);
    }
  });

  it("정리 대상 목록의 이름이 audit.prune meta의 키다", () => {
    expect(RETENTION_TARGETS.map((t) => t.name)).toEqual(["audit", "notifications", "unread_notifications", "sessions", "remember_tokens", "login_attempts", "ai_messages", "ai_threads"]);
  });
});

describe("보존 정리: 로그인 세션과 「이 기기 기억」(이슈 216)", () => {
  // 이 두 대상의 소유자 함수는 기준을 DB의 지금 − 30일로도 묶는다. 그래서 미래의 NOW 대신 실제 지금을 쓴다.
  const BASE = new Date();
  const ago = (days: number, extraMs = 0) => new Date(BASE.getTime() - days * DAY - extraMs);
  const later = new Date(BASE.getTime() + DAY);
  const session = (over: { expiresAt: Date; revokedAt?: Date; teacher?: true }) =>
    db.session.create({
      data: {
        tokenHash: `h-${crypto.randomUUID()}`,
        ...(over.teacher ? { teacherId: world.teacherA.id } : { studentId: world.studentA1.id }),
        expiresAt: over.expiresAt,
        revokedAt: over.revokedAt ?? null,
      },
    });
  const remember = (over: { expiresAt?: Date; revokedAt?: Date }) =>
    db.rememberToken.create({
      data: {
        studentId: world.studentA1.id,
        selector: `s-${crypto.randomUUID()}`,
        validatorHash: "v",
        expiresAt: over.expiresAt ?? later,
        hardExpiresAt: later, // DB 제약: expires_at <= hard_expires_at
        revokedAt: over.revokedAt ?? null,
      },
    });

  it("세션은 만료 또는 폐기한 지 30일을 넘긴 것만 지운다(교사 세션도 같다)", async () => {
    const gone = [
      await session({ expiresAt: ago(30, 1_000) }),
      await session({ expiresAt: later, revokedAt: ago(30, 1_000) }),
      await session({ expiresAt: ago(30, 1_000), teacher: true }),
    ];
    const kept = [
      await session({ expiresAt: later }), // 살아 있다
      await session({ expiresAt: ago(30, -60_000) }),
      await session({ expiresAt: later, revokedAt: ago(30, -60_000) }),
      await session({ expiresAt: later, teacher: true }),
    ];
    const result = await pruneRetention(BASE);
    expect(result.sessions).toBe(gone.length);
    expect((await db.session.findMany()).map((r) => r.id).sort()).toEqual(kept.map((r) => r.id).sort());
  });

  it("기억한 기기는 만료 또는 폐기한 때부터 30일을 넘긴 것만 지운다", async () => {
    const gone = [await remember({ expiresAt: ago(30, 1_000) }), await remember({ revokedAt: ago(30, 1_000) })];
    const kept = [await remember({}), await remember({ expiresAt: ago(30, -60_000) }), await remember({ revokedAt: ago(30, -60_000) })];
    const result = await pruneRetention(BASE);
    expect(result.remember_tokens).toBe(gone.length);
    expect((await db.rememberToken.findMany()).map((r) => r.id).sort()).toEqual(kept.map((r) => r.id).sort());
  });

  it("많은 행은 묶음으로 나눠 지우고, 다시 돌리면 남은 것이 없고 살아 있는 것은 그대로다", async () => {
    const live = await session({ expiresAt: later });
    await db.session.createMany({ data: Array.from({ length: 250 }, (_, i) => ({ tokenHash: `bulk-${i}-${crypto.randomUUID()}`, studentId: world.studentA1.id, expiresAt: ago(40) })) });
    expect((await pruneRetention(BASE, { batchSize: 100 })).sessions).toBe(250);
    expect((await pruneRetention(BASE, { batchSize: 100 })).sessions).toBe(0);
    expect((await db.session.findMany()).map((r) => r.id)).toEqual([live.id]);
    expect(await pruneRows()).toHaveLength(1);
  });
});

describe("보존 정리: 로그인 실패·횟수 제한 기록(이슈 216)", () => {
  // 소유자 함수가 DB의 지금으로 재므로 실제 시각을 쓴다.
  const at = (days: number, extraMs = 0) => new Date(Date.now() - days * DAY - extraMs);
  const row = (windowStartedAt: Date, lockedUntil: Date | null = null) =>
    db.loginAttempt.create({ data: { key: crypto.randomUUID(), failCount: 3, windowStartedAt, lockedUntil } });
  const ids = async () => (await db.loginAttempt.findMany()).map((r) => r.id).sort();

  it("창을 시작한 지 90일이 지나고 잠겨 있지 않은 행만 지운다. 두 번 돌려도 같다", async () => {
    await row(at(90, 1_000));
    await row(at(400), at(1));
    const kept = [await row(at(90, -60_000)), await row(at(1)), await row(at(400), at(-1))];
    expect((await pruneRetention(new Date())).login_attempts).toBe(2);
    expect((await pruneRetention(new Date())).login_attempts).toBe(0);
    expect(await ids()).toEqual(kept.map((r) => r.id).sort());
  });

  it("신뢰 기기 발급 상한(90일 창)은 창이 끝나기 전에 풀리지 않고, 지운 뒤의 횟수는 행이 남아 있을 때와 같다", async () => {
    const target = studentLimitTarget("student:trust-issue", world.studentA1.id, TRUST_ISSUE_RULE, "trust-issue");
    const issue = async (when: Date) => (await bump([target], when))[0].failCount;
    const started = at(89);
    for (let i = 0; i < TRUST_ISSUE_RULE.max; i++) await issue(started);
    await pruneRetention(new Date());
    expect(await issue(new Date())).toBe(TRUST_ISSUE_RULE.max + 1); // 잠겨 있다

    // 창과 잠금이 모두 지난 행: 지우지 않았을 때도 1부터 다시 센다.
    await db.loginAttempt.update({ where: { key: target.key }, data: { windowStartedAt: at(91), lockedUntil: at(1) } });
    await pruneRetention(new Date());
    expect(await db.loginAttempt.count()).toBe(0);
    expect(await issue(new Date())).toBe(1);
  });
});

describe("보존 정리: AI 기록(ADR 0024 5절)", () => {
  const thread = (createdAt: Date) => db.aiThread.create({ data: { courseId: world.courseA.id, studentId: world.studentA1.id, createdAt } });
  const message = (threadId: string, createdAt: Date, role: "user" | "assistant" = "user") =>
    db.aiMessage.create({ data: { threadId, courseId: world.courseA.id, studentId: world.studentA1.id, role, content: "내용", createdAt } });

  it("메시지는 365일을 넘긴 것만 지운다(경계: 365일보다 1ms 젊으면 남는다)", async () => {
    const t = await thread(ago(1));
    const old = await message(t.id, ago(365, 1));
    const edge = await message(t.id, ago(365, -1));
    const fresh = await message(t.id, ago(1), "assistant");
    const result = await pruneRetention(NOW);
    expect(result.ai_messages).toBe(1);
    const left = (await db.aiMessage.findMany()).map((m) => m.id);
    expect(left).not.toContain(old.id);
    expect(left).toEqual(expect.arrayContaining([edge.id, fresh.id]));
  });

  it("오래된 스레드라도 최근 메시지가 남아 있으면 지우지 않는다(메시지가 CASCADE로 같이 지워지지 않는다)", async () => {
    const t = await thread(ago(400));
    const recent = await message(t.id, ago(2));
    const result = await pruneRetention(NOW);
    expect(result.ai_threads).toBe(0);
    expect(await db.aiThread.findUnique({ where: { id: t.id } })).not.toBeNull();
    expect(await db.aiMessage.findUnique({ where: { id: recent.id } })).not.toBeNull();
  });

  it("메시지가 모두 지워진 오래된 스레드는 같은 실행에서 지우고, 메시지가 없는 365일 안의 스레드는 남긴다", async () => {
    const stale = await thread(ago(400));
    await message(stale.id, ago(380));
    const emptyOld = await thread(ago(365, 1));
    const emptyEdge = await thread(ago(365, -1));
    const result = await pruneRetention(NOW);
    expect(result).toMatchObject({ ai_messages: 1, ai_threads: 2 });
    const left = (await db.aiThread.findMany()).map((t) => t.id);
    expect(left).toEqual([emptyEdge.id]);
    expect(left).not.toContain(stale.id);
    expect(left).not.toContain(emptyOld.id);
  });

  it("ai_usage_daily는 정리 대상이 아니다(메시지가 지워져도 예산이 되살아나지 않는다)", async () => {
    await db.aiUsageDaily.create({ data: { onDate: new Date("2025-01-01T00:00:00Z"), costUsd: "1.5", requestCount: 3 } });
    await pruneRetention(NOW);
    expect(await db.aiUsageDaily.count()).toBe(1);
  });
});

describe("보존 정리: 일정", () => {
  it("하루 한 번 03:30 KST(tz Asia/Seoul)로 등록한다", async () => {
    expect(RETENTION_CRON).toBe("30 3 * * *");
    expect(RETENTION_TZ).toBe("Asia/Seoul");
    const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, max: 4 });
    boss.on("error", (error) => console.error(error));
    await boss.start();
    try {
      await startRetention(boss, { pollingIntervalSeconds: 0.5 });
      const [schedule] = await boss.getSchedules(RETENTION_QUEUE);
      expect(schedule).toMatchObject({ name: RETENTION_QUEUE, cron: "30 3 * * *", timezone: "Asia/Seoul" });
      // 03:30 KST = 18:30 UTC(전날): tz를 빠뜨리면 UTC 03:30(= 12:30 KST, 수업 시간)이 된다.
      const [next] = boss.previewSchedule(schedule.cron, { tz: schedule.timezone, count: 1, from: new Date("2027-06-10T00:00:00Z") });
      expect(next.toISOString()).toBe("2027-06-10T18:30:00.000Z");
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  });
});
