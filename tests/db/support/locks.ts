import { expect } from "vitest";
import { db } from "@/lib/db";

// 동시 실행 시험의 순서 고정: 시간에 기대지 않고, 트랜잭션을 붙잡아 두고 상대가 잠금을 기다리는 것을 확인한 뒤 놓는다.

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/** 잠금을 기다리는 문장이 `waiters`개 이상이 될 때까지 본다. `work`가 기다리지 않고 끝나 버리면 실패한다. */
export async function expectWaiting(work: Promise<unknown>, waiters = 1): Promise<void> {
  let settled = false;
  void work.then(
    () => (settled = true),
    () => (settled = true),
  );
  await expect
    .poll(
      async () => {
        if (settled) throw new Error("잠금을 기다리지 않고 끝났습니다.");
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return n;
      },
      { timeout: 15_000 },
    )
    .toBeGreaterThanOrEqual(waiters);
}

/** 트랜잭션을 연 채로 `held`를 하고, 돌려준 함수를 부를 때 커밋한다. 부르는 쪽은 `finally`에서 부른다. */
export async function hold(held: (tx: Tx) => Promise<unknown>): Promise<() => Promise<void>> {
  let release = () => {};
  let ready = () => {};
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const done = db.$transaction(
    async (tx) => {
      await held(tx);
      ready();
      await gate;
    },
    { timeout: 60_000 },
  );
  await Promise.race([isReady, done]);
  return async () => {
    release();
    await done;
  };
}
