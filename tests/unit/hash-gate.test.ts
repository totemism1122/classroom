import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { BUSY_RETRY_AFTER_SECONDS, createGate } from "@/modules/auth/hash-gate";
import { HASH_CONCURRENCY, HASH_QUEUE } from "@/modules/auth/rate-limit";

// 손으로 열고 닫는 작업: finish를 부를 때까지 끝나지 않는다.
function manualTask() {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  return { run: () => done, finish };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("해시 동시 실행 상한 (ADR 0012)", () => {
  it("상한은 동시 4, 대기 50", () => {
    expect([HASH_CONCURRENCY, HASH_QUEUE]).toEqual([4, 50]);
  });

  it("동시에 limit개까지만 실행하고 나머지는 대기한다", async () => {
    const gate = createGate(4, 50);
    let running = 0;
    let peak = 0;
    const tasks = Array.from({ length: 10 }, () => manualTask());
    const results = tasks.map((t) =>
      gate.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await t.run();
        running--;
      }),
    );
    await tick();
    expect(running).toBe(4);
    for (const t of tasks) {
      t.finish();
      await tick();
    }
    await Promise.all(results);
    expect(peak).toBe(4);
    expect(running).toBe(0);
  });

  it("대기열이 차면 503 busy + Retry-After를 throw한다 (4 실행 + 50 대기 = 54까지 받는다)", async () => {
    const gate = createGate(4, 50);
    const tasks = Array.from({ length: 54 }, () => manualTask());
    const accepted = tasks.map((t) => gate.run(t.run));
    await tick();

    const rejected = await gate.run(async () => "never").catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(HttpError);
    expect(rejected).toMatchObject({ status: 503, code: "busy", headers: { "Retry-After": String(BUSY_RETRY_AFTER_SECONDS) } });

    for (const t of tasks) t.finish();
    await Promise.all(accepted);
  });

  it("끝나면 자리가 비어 다음 대기자가 실행된다 (오류로 끝나도 자리를 돌려준다)", async () => {
    const gate = createGate(1, 1);
    const failing = gate.run(async () => {
      throw new Error("boom");
    });
    const next = gate.run(async () => "ok");
    await expect(failing).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
    await expect(gate.run(async () => "again")).resolves.toBe("again");
  });
});
