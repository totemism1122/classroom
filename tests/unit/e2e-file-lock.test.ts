import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestInfo } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileLock, exclusiveWith, lockId, WAIT_MAX_MS, type FileLock } from "../e2e/support/file-lock";

// e2e 시험들이 나눠 쓰는 파일 잠금(tests/e2e/support/file-lock.ts, 이슈 #178, #283).

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string;
let lockDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "classroom-lock-test-"));
  lockDir = join(dir, "lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function leaveExpiredLock(): void {
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner"), JSON.stringify({ id: "dead", expiresAt: 0 }));
}

describe("만료된 잠금 버리기", () => {
  it("만료를 본 뒤 옮기기 전에 다른 대기자가 먼저 버리고 잡아도, 잠금은 한 명만 갖는다", async () => {
    leaveExpiredLock();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let secondAcquired = () => {};
    const gate = new Promise<void>((resolve) => (secondAcquired = resolve));
    // 첫 대기자의 rename을, 둘째가 잠금을 잡을 때(그럴 수 없으면 1초 뒤)까지 붙잡는다.
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await Promise.race([gate, sleep(1000)]);
      return actual.rename(from, to);
    });
    const lock = createFileLock(lockDir, "시험");
    const acquired: string[] = [];
    const first = lock.acquire("first", 60_000).then(() => acquired.push("first"));
    await vi.waitFor(() => expect(rename).toHaveBeenCalled());
    const second = lock.acquire("second", 60_000).then(() => {
      acquired.push("second");
      secondAcquired();
    });

    await sleep(2000);
    expect(acquired).toHaveLength(1);

    await lock.release(acquired[0]); // 남은 대기자가 이어받는다
    await Promise.all([first, second]);
    expect(acquired).toHaveLength(2);
  });

  it("버리던 워커가 죽어 남긴 표시가 있어도 만료된 잠금을 버리고 잡는다", async () => {
    leaveExpiredLock();
    mkdirSync(`${lockDir}.breaking`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${lockDir}.breaking`, old, old);
    const lock = createFileLock(lockDir, "시험");
    await lock.acquire("next", 60_000);
    expect(await lock.owns("next")).toBe(true);
  });
});

describe("대기 순서", () => {
  const queueDir = () => `${lockDir}.queue`;
  const tickets = () => (existsSync(queueDir()) ? readdirSync(queueDir()) : []);

  // 잡으면 이름을 적고 바로 푼다.
  const waiter = (lock: FileLock, id: string, order: string[]) =>
    lock.acquire(id, 60_000).then(async () => {
      order.push(id);
      await lock.release(id);
    });

  it("풀린 직후에 온 시험이 먼저 기다리던 시험을 앞지르지 않는다", async () => {
    const lock = createFileLock(lockDir, "시험");
    await lock.acquire("holder", 60_000);
    const order: string[] = [];
    const early = waiter(lock, "early", order);
    await sleep(100);
    await lock.release("holder");
    await Promise.all([early, waiter(lock, "late", order)]);
    expect(order).toEqual(["early", "late"]);
  });

  it("여러 대기자는 온 순서대로 잡고, 순번을 남기지 않는다", async () => {
    const lock = createFileLock(lockDir, "시험");
    await lock.acquire("holder", 60_000);
    const ids = ["a", "b", "c", "d", "e"];
    const order: string[] = [];
    const waiting = [];
    for (const id of ids) {
      waiting.push(waiter(lock, id, order));
      await sleep(60);
    }
    await lock.release("holder");
    await Promise.all(waiting);
    expect(order).toEqual(ids);
    expect(tickets()).toEqual([]);
  });

  it("같은 때 온 둘도 한 명씩 잡는다", async () => {
    const lock = createFileLock(lockDir, "시험");
    const order: string[] = [];
    await Promise.all([waiter(lock, "a", order), waiter(lock, "b", order)]);
    expect(order).toEqual(["a", "b"]);
  });

  it("죽은 워커가 남긴 순번은 만료된 잠금이 함께 남아 있어도 줄을 막지 않는다", async () => {
    leaveExpiredLock();
    mkdirSync(queueDir());
    const dead = join(queueDir(), "0000000000000-dead");
    writeFileSync(dead, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(dead, old, old);
    const lock = createFileLock(lockDir, "시험");
    await lock.acquire("next", 60_000);
    expect(await lock.owns("next")).toBe(true);
    expect(tickets()).toEqual([]);
  });

  it("기다리다 포기한 시험은 순번을 지운다", async () => {
    const lock = createFileLock(lockDir, "시험");
    await lock.acquire("holder", 3 * WAIT_MAX_MS);
    const failed = expect(lock.acquire("quitter", 60_000)).rejects.toThrow("잠금을");
    await vi.waitFor(() => expect(tickets()).toHaveLength(1));
    const later = Date.now() + WAIT_MAX_MS + 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await failed;
    } finally {
      now.mockRestore();
    }
    expect(tickets()).toEqual([]);
    expect(await lock.owns("holder")).toBe(true);
  });
});

describe("exclusiveWith", () => {
  type Hook = (fixtures: object, info: TestInfo) => Promise<void>;
  const info = { workerIndex: 1, testId: "t", retry: 0, timeout: 1000, setTimeout: () => {} } as unknown as TestInfo;

  function register(lock: FileLock) {
    const hooks = { before: null as unknown as Hook, after: null as unknown as Hook };
    const fake = { beforeEach: (fn: Hook) => (hooks.before = fn), afterEach: (fn: Hook) => (hooks.after = fn) };
    const restored = { afterAcquire: vi.fn(async () => {}), beforeRelease: vi.fn(async () => {}) };
    exclusiveWith(fake as never, () => lock, restored);
    return { hooks, restored };
  }

  it("잠금을 못 잡은 시험은 afterEach에서 공유 상태를 초기화하지 않고, 남의 잠금도 풀지 않는다", async () => {
    const real = createFileLock(lockDir, "시험");
    await real.acquire("other", 60_000);
    const { hooks, restored } = register({ ...real, acquire: async () => Promise.reject(new Error("잠금을 잡지 못했습니다")) });
    await expect(hooks.before({}, info)).rejects.toThrow("잡지 못했습니다");
    await hooks.after({}, info);
    expect(restored.beforeRelease).not.toHaveBeenCalled();
    expect(await real.owns("other")).toBe(true);
  });

  it("잠금을 잡은 시험은 afterEach에서 초기화한 뒤 푼다", async () => {
    const lock = createFileLock(lockDir, "시험");
    const { hooks, restored } = register(lock);
    await hooks.before({}, info);
    await hooks.after({}, info);
    expect(restored.beforeRelease).toHaveBeenCalledOnce();
    expect(await lock.owns(lockId(info))).toBe(false);
  });
});
