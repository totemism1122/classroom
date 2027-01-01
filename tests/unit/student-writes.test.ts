import { describe, expect, it } from "vitest";
import { takeUnseenWrites, trackWrite, writeState } from "@/lib/student-writes";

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
