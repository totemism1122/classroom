import { afterAll, afterEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { record } from "@/modules/audit";

const ACTION = "test.audit.";

afterEach(async () => {
  await db.auditLog.deleteMany({ where: { action: { startsWith: ACTION } } });
});
afterAll(async () => {
  await db.$disconnect();
});

describe("audit.record", () => {
  it("행위자·강좌·행위·대상·meta를 기록하고 created_at이 채워진다", async () => {
    const actorId = "11111111-1111-4111-8111-111111111111";
    const courseId = "22222222-2222-4222-8222-222222222222";
    await record({ actorType: "teacher", actorId, courseId, action: `${ACTION}reissue`, target: "student:3", meta: { reason: "분실", count: 1 } });
    const row = await db.auditLog.findFirstOrThrow({ where: { action: `${ACTION}reissue` } });
    expect(row).toMatchObject({ actorType: "teacher", actorId, courseId, target: "student:3", meta: { reason: "분실", count: 1 } });
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("시스템 행위는 actorId 없이, 선택 항목 없이 기록할 수 있다", async () => {
    await record({ actorType: "system", actorId: null, action: `${ACTION}cleanup` });
    const row = await db.auditLog.findFirstOrThrow({ where: { action: `${ACTION}cleanup` } });
    expect(row).toMatchObject({ actorType: "system", actorId: null, courseId: null, target: null, meta: null });
  });

  it("IP를 저장하는 열이 없다", async () => {
    const cols = await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_log'`;
    expect(cols.map((c) => c.column_name).filter((c) => /ip|addr|agent/i.test(c))).toEqual([]);
  });

  it("비밀 키가 들어간 meta는 거부하고 아무것도 저장하지 않는다", async () => {
    await expect(
      record({ actorType: "teacher", actorId: null, action: `${ACTION}leak`, meta: { nested: { newPassword: "hunter2" } } }),
    ).rejects.toThrow(/meta/);
    expect(await db.auditLog.count({ where: { action: `${ACTION}leak` } })).toBe(0);
  });
});
