import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { today } from "@/lib/time";
import { pathForKey } from "@/modules/files/storage";
import { TEST_SESSION_SECRET } from "../support/test-secrets";
import { makeStudent, makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";
import { seedAi, seedTraces, seedWork } from "./support/student-data";

// 복구 뒤 재적용·운영자의 첫 삭제(이슈 189, ADR 0028 6절). 스크립트를 실제로 실행한다.
const root = join(import.meta.dirname, "..", "..");
let world: World;
let filesDir: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-reapply-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  vi.stubEnv("SESSION_SECRET", TEST_SESSION_SECRET);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetRuntime();
});

const run = (args: string[], input = "", env: Record<string, string | undefined> = {}) =>
  spawnSync(process.execPath, ["--import", "tsx", "scripts/reapply-erasures.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    input,
    env: { ...process.env, SESSION_SECRET: TEST_SESSION_SECRET, FILES_DIR: filesDir, ...env },
  });

async function seed(number: number) {
  const student = await makeStudent({ course: world.courseB, number, name: "복구학생" }); // 복구된 행은 active일 수 있다
  const work = await seedWork({ studentId: student.id, courseId: world.courseB.id, teacherId: world.teacherB.id });
  await seedAi({ studentId: student.id, courseId: world.courseB.id, question: "q", answer: "a" });
  await seedTraces({ studentId: student.id, courseId: world.courseB.id, teacherId: world.teacherB.id, number, entryId: work.entry.id });
  return { student, work };
}

describe("scripts/reapply-erasures.ts", () => {
  it("재적용: active인 학생도 확인 없이 지우고, 없는 id는 건너뛰며, owner 알림을 만들지 않는다. 두 번 실행해도 같다", async () => {
    const { student, work } = await seed(11);
    const other = await seed(12);
    const missing = crypto.randomUUID();
    const first = run([missing, student.id]);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(missing);
    expect(first.stdout).toContain(student.id);
    expect(first.stdout).not.toContain("복구학생");
    expect(first.stdout).toContain("지움 1, 없음 1");
    expect(first.stdout).toContain(`주의: 없는 uuid 1개`);
    expect(await db.student.count({ where: { id: student.id } })).toBe(0);
    expect(await db.sheetEntry.count({ where: { studentId: student.id } })).toBe(0);
    expect(existsSync(pathForKey(work.storageKey))).toBe(false);
    expect(existsSync(pathForKey(other.work.storageKey))).toBe(true);
    expect(await db.student.count({ where: { id: other.student.id } })).toBe(1);
    expect(await db.notification.count({ where: { kind: "student_erased" } })).toBe(0);
    const audit = await db.auditLog.findMany({ where: { action: "student.erase" } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "system", actorId: null, target: null });
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(student.id);

    const second = run([student.id]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("지움 0, 없음 1");
    expect(await db.auditLog.count({ where: { action: "student.erase" } })).toBe(1);
  });

  it("첫 삭제: 건수를 보여 주고 '번호 이름' 확인이 맞아야 지운 뒤 uuid와 날짜를 출력한다", async () => {
    const { student } = await seed(13);
    const wrong = run(["--first", student.id], "13 다른이름\n");
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain("sheet_entries");
    expect(await db.student.count({ where: { id: student.id } })).toBe(1);

    const right = run(["--first", student.id], "13 복구학생\n");
    expect(right.status, right.stderr).toBe(0);
    expect(right.stdout).toContain(student.id);
    expect(right.stdout).toContain(today());
    expect(await db.student.count({ where: { id: student.id } })).toBe(0);
  });

  it("인자가 없거나 uuid가 아니거나 환경변수가 빠지면 아무것도 지우지 않고 실패한다", async () => {
    const { student } = await seed(14);
    for (const result of [run([]), run([student.id, "abc"]), run(["--first", student.id, student.id]), run([student.id], "", { FILES_DIR: "" }), run([student.id], "", { SESSION_SECRET: "" })]) {
      expect(result.status).toBe(1);
    }
    expect(await db.student.count({ where: { id: student.id } })).toBe(1);
  });
});
