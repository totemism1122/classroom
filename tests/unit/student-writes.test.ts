import { describe, expect, it } from "vitest";
import { confirmLeave } from "@/lib/leave-guard";
import { staleRead, takeUnseenWrites, trackWrite, writeState } from "@/lib/student-writes";

const ok = Promise.resolve({ ok: true });

describe("학생 쓰기 표시", () => {
  it("쓴 것이 없으면 다시 읽지 않고, 성공한 쓰기 뒤에는 화면마다 한 번 읽는다", async () => {
    expect(takeUnseenWrites("s1", "c1", "home")).toBe(false);
    await trackWrite("s1", "c1", ok);
    expect(takeUnseenWrites("s1", "c1", "home")).toBe(true);
    expect(takeUnseenWrites("s1", "c1", "home")).toBe(false);
    expect(takeUnseenWrites("s1", "c1", "assessment")).toBe(true);
  });

  it("가는 중에는 읽지 않고 끝난 뒤에 읽는다", async () => {
    let finish!: (value: { ok: boolean }) => void;
    await trackWrite("s2", "c1", ok);
    const running = trackWrite("s2", "c1", new Promise<{ ok: boolean }>((resolve) => (finish = resolve)));
    expect(writeState("s2", "c1")).toBe("1:1");
    expect(takeUnseenWrites("s2", "c1", "home")).toBe(false);
    finish({ ok: true });
    await running;
    expect(takeUnseenWrites("s2", "c1", "home")).toBe(true);
  });

  it("다른 학생·다른 강좌에는 남지 않는다", async () => {
    await trackWrite("s3", "c1", ok);
    expect(takeUnseenWrites("s4", "c1", "home")).toBe(false);
    expect(takeUnseenWrites("s3", "c2", "home")).toBe(false);
  });

  it("실패하거나 답이 없으면 읽지 않고, 이미 제출됨·버전 충돌은 읽는다", async () => {
    await trackWrite("s5", "c1", Promise.resolve({ ok: false }));
    await trackWrite("s5", "c1", Promise.reject(new Error("x"))).catch(() => {});
    expect(writeState("s5", "c1")).toBe("0:0");
    for (const code of ["entry_locked", "version_conflict"]) await trackWrite("s5", "c1", Promise.resolve({ ok: false, code }));
    expect(writeState("s5", "c1")).toBe("0:2");
  });
});

describe("옛 읽기 판별(교사 채점, 이슈 341)", () => {
  it("처음 보는 읽기는 새것이고, 그 뒤에 쓰면 옛것이 된다", async () => {
    expect(staleRead("t1", "c1", "read-a")).toBe(false);
    await trackWrite("t1", "c1", ok);
    expect(staleRead("t1", "c1", "read-a")).toBe(true);
    expect(staleRead("t1", "c1", "read-b")).toBe(false); // 쓴 뒤에 읽은 화면
  });

  it("가는 중인 쓰기가 있을 때 본 읽기는 끝난 뒤에 옛것이 된다", async () => {
    let finish!: (value: { ok: boolean }) => void;
    const running = trackWrite("t2", "c1", new Promise<{ ok: boolean }>((resolve) => (finish = resolve)));
    expect(staleRead("t2", "c1", "read-c")).toBeNull();
    finish({ ok: true });
    await running;
    expect(staleRead("t2", "c1", "read-c")).toBe(true);
  });

  it("떠나기로 한 뒤에 끝난 쓰기는 다음에 처음 보는 읽기도 옛것으로 본다(서버가 저장 전에 읽은 새 화면)", async () => {
    let finish!: (value: { ok: boolean }) => void;
    const running = trackWrite("t3", "c1", new Promise<{ ok: boolean }>((resolve) => (finish = resolve)));
    confirmLeave();
    finish({ ok: true });
    await running;
    expect(staleRead("t3", "c1", "read-d")).toBe(true);
    expect(staleRead("t3", "c1", "read-e")).toBe(false);
  });
});
