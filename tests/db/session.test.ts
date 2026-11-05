import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  MFA_SESSION_SECONDS,
  STUDENT_SESSION_SECONDS,
  TEACHER_SESSION_SECONDS,
  createSession,
  findActiveSession,
  hashSessionToken,
  promoteMfaSession,
  revokeAllForStudent,
  revokeSession,
} from "@/modules/auth/session";
import { makeWorld, type World } from "./support/builders";
import { resetDb } from "./support/reset";

let w: World;
beforeAll(async () => {
  await resetDb();
  w = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
});

describe("세션 생성", () => {
  it("DB에는 SHA-256 해시만 있고 원 토큰은 어느 열에도 없다", async () => {
    const { token } = await createSession({ studentId: w.studentA1.id });
    const row = await db.session.findUniqueOrThrow({ where: { tokenHash: hashSessionToken(token) } });
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token);
    const raw = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM sessions WHERE sessions::text LIKE ${"%" + token + "%"}`;
    expect(Number(raw[0].n)).toBe(0);
  });

  it("학생 12시간, 교사 8시간, mfa_pending 10분", async () => {
    const at = new Date("2094-04-01T00:00:00Z");
    const s = await createSession({ studentId: w.studentA1.id }, at);
    const t = await createSession({ teacherId: w.teacherA.id, mfaPending: false }, at);
    const m = await createSession({ teacherId: w.teacherA.id, mfaPending: true }, at);
    expect(s.expiresAt.getTime() - at.getTime()).toBe(STUDENT_SESSION_SECONDS * 1000);
    expect(t.expiresAt.getTime() - at.getTime()).toBe(TEACHER_SESSION_SECONDS * 1000);
    expect(m.expiresAt.getTime() - at.getTime()).toBe(MFA_SESSION_SECONDS * 1000);
    expect([s.maxAgeSeconds, t.maxAgeSeconds, m.maxAgeSeconds]).toEqual([43200, 28800, 600]);
    const rows = await db.session.findMany({ where: { tokenHash: { in: [s, t, m].map((x) => hashSessionToken(x.token)) } } });
    expect(rows.map((r) => r.mfaPending).sort()).toEqual([false, false, true]);
  });

  it("서로 다른 세션은 서로 다른 토큰을 가진다", async () => {
    const a = await createSession({ studentId: w.studentA1.id });
    const b = await createSession({ studentId: w.studentA1.id });
    expect(a.token).not.toBe(b.token);
  });
});

describe("세션 조회·폐기", () => {
  it("유효한 세션은 찾고, 모르는 토큰·만료·폐기는 null이다", async () => {
    const live = await createSession({ studentId: w.studentA1.id });
    expect((await findActiveSession(live.token))?.studentId).toBe(w.studentA1.id);
    expect(await findActiveSession("not-a-real-token")).toBeNull();

    const old = await createSession({ studentId: w.studentA1.id }, new Date(Date.now() - 13 * 3600_000));
    expect(await findActiveSession(old.token)).toBeNull();

    const revoked = await createSession({ studentId: w.studentA1.id });
    expect(await revokeSession(revoked.token)).toBe(1);
    expect(await findActiveSession(revoked.token)).toBeNull();
    expect(await revokeSession(revoked.token)).toBe(0); // 이미 폐기됨
  });

  it("학생별 전부 폐기는 그 학생의 세션만 끊는다", async () => {
    const a1 = await createSession({ studentId: w.studentA1.id });
    const a2 = await createSession({ studentId: w.studentA1.id });
    const other = await createSession({ studentId: w.studentA2.id });
    expect(await revokeAllForStudent(w.studentA1.id)).toBeGreaterThanOrEqual(2);
    expect(await findActiveSession(a1.token)).toBeNull();
    expect(await findActiveSession(a2.token)).toBeNull();
    expect(await findActiveSession(other.token)).not.toBeNull();
  });

  it("last_seen_at은 5분이 지났을 때만 갱신한다", async () => {
    const created = new Date(Date.now() - 4 * 60_000);
    const fresh = await createSession({ studentId: w.studentA1.id }, created);
    await findActiveSession(fresh.token);
    const unchanged = await db.session.findUniqueOrThrow({ where: { tokenHash: hashSessionToken(fresh.token) } });
    expect(unchanged.lastSeenAt.getTime()).toBe(created.getTime());

    const stale = await createSession({ studentId: w.studentA1.id }, new Date(Date.now() - 6 * 60_000));
    const before = Date.now();
    await findActiveSession(stale.token);
    const touched = await db.session.findUniqueOrThrow({ where: { tokenHash: hashSessionToken(stale.token) } });
    expect(touched.lastSeenAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("만료 경계", () => {
  it("expiresAt과 같은 순간부터 만료이고, 1ms 전까지는 유효하다", async () => {
    const at = new Date("2094-05-01T00:00:00Z");
    const { token, expiresAt } = await createSession({ studentId: w.studentA1.id }, at);
    expect(await findActiveSession(token, new Date(expiresAt.getTime() - 1))).not.toBeNull();
    expect(await findActiveSession(token, expiresAt)).toBeNull();
    expect(await findActiveSession(token, new Date(expiresAt.getTime() + 1))).toBeNull();
  });
});

describe("promoteMfaSession", () => {
  const teacherPending = () => createSession({ teacherId: w.teacherA.id, mfaPending: true });

  it("pending 세션을 폐기하고 새 토큰의 정식 교사 세션(8시간)을 발급한다", async () => {
    const pending = await teacherPending();
    const at = new Date();
    const full = await promoteMfaSession(pending.token, at);
    expect(full).not.toBeNull();
    expect(full!.token).not.toBe(pending.token);
    expect(full!.maxAgeSeconds).toBe(TEACHER_SESSION_SECONDS);
    expect(full!.expiresAt.getTime() - at.getTime()).toBe(TEACHER_SESSION_SECONDS * 1000);

    expect(await findActiveSession(pending.token)).toBeNull(); // 구 토큰은 더 못 쓴다
    const session = await findActiveSession(full!.token);
    expect(session).toMatchObject({ teacherId: w.teacherA.id, mfaPending: false, studentId: null });
  });

  it("같은 pending 토큰으로 두 번 승격할 수 없고, 동시에 불러도 하나만 성공한다", async () => {
    const first = await teacherPending();
    expect(await promoteMfaSession(first.token)).not.toBeNull();
    expect(await promoteMfaSession(first.token)).toBeNull();

    const race = await teacherPending();
    const results = await Promise.all([promoteMfaSession(race.token), promoteMfaSession(race.token), promoteMfaSession(race.token)]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it("만료된 pending, 정식 교사 세션, 학생 세션, 모르는 토큰은 null이고 새 세션도 만들지 않는다", async () => {
    const before = await db.session.count({ where: { teacherId: w.teacherA.id } });
    const expired = await createSession({ teacherId: w.teacherA.id, mfaPending: true }, new Date(Date.now() - 11 * 60_000));
    const full = await createSession({ teacherId: w.teacherA.id, mfaPending: false });
    const student = await createSession({ studentId: w.studentA1.id });
    const created = before + 2; // expired와 full 두 개만 늘었다
    for (const token of [expired.token, full.token, student.token, "unknown-token"]) {
      expect(await promoteMfaSession(token), token).toBeNull();
    }
    expect(await db.session.count({ where: { teacherId: w.teacherA.id } })).toBe(created);
  });
});
