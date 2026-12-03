import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { RETENTION_CRON, RETENTION_QUEUE, RETENTION_TZ, RETENTION_TARGETS, pruneRetention, startRetention } from "../../worker/src/retention";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 보존 정리 잡(ADR 0023 4절, 이슈 148): 경계, 읽지 않은 알림, 배치 나눔, audit.prune, 일정 값.
const DAY = 86_400_000;
const NOW = new Date("2027-06-10T03:30:00.000Z");
const ago = (days: number, extraMs = 0) => new Date(NOW.getTime() - days * DAY - extraMs);

let world: World;

beforeAll(async () => {
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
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

  it("읽지 않은 알림은 아무리 오래돼도 지우지 않는다", async () => {
    const unread = await note({ createdAt: ago(1000), readAt: null });
    const result = await pruneRetention(NOW);
    expect(await db.notification.findUnique({ where: { id: unread.id } })).not.toBeNull();
    expect(result.notifications).toBe(0);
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
    expect(rows[0]).toMatchObject({ actorType: "system", actorId: null, courseId: null, meta: { audit: 2, notifications: 1 } });
  });

  it("지운 행이 없으면 audit.prune을 남기지 않는다", async () => {
    await audit(ago(1));
    const result = await pruneRetention(NOW);
    expect(result).toEqual({ audit: 0, notifications: 0 });
    expect(await pruneRows()).toHaveLength(0);
  });

  it("정리 대상 목록의 이름이 audit.prune meta의 키다", () => {
    expect(RETENTION_TARGETS.map((t) => t.name)).toEqual(["audit", "notifications"]);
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
