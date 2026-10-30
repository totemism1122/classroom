import { HttpError } from "@/lib/errors";
import { HASH_CONCURRENCY, HASH_QUEUE } from "./rate-limit";

/** 가득 찼을 때 클라이언트가 다시 시도할 때까지 기다릴 초 */
export const BUSY_RETRY_AFTER_SECONDS = 2;

export type Gate = {
  /** fn을 실행한다. 동시 실행 한도가 차면 대기하고, 대기열까지 차면 503 busy를 throw한다. */
  run<T>(fn: () => Promise<T>): Promise<T>;
};

// 프로세스 안 세마포어. Argon2id 1회가 19MiB를 쓰므로(ADR 0008) 동시 실행 수에 상한을 둔다(ADR 0012).
// 여러 프로세스로 늘리면 프로세스마다 상한이 따로 적용된다(현재 app 컨테이너는 1개).
export function createGate(limit: number, maxWaiting: number): Gate {
  let running = 0;
  const waiting: Array<() => void> = [];

  async function acquire(): Promise<void> {
    if (running < limit) {
      running++;
      return;
    }
    if (waiting.length >= maxWaiting) {
      throw new HttpError(503, "요청이 많습니다. 잠시 후 다시 시도해 주세요.", "busy", {
        "Retry-After": String(BUSY_RETRY_AFTER_SECONDS),
      });
    }
    // 자리를 물려받으므로 running은 그대로 둔다.
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  function release(): void {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }

  return {
    async run(fn) {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

/**
 * 학생 코드 해시(Argon2id) 계산의 동시 실행 상한. 로그인과 코드 발급(courses)이 같은 인스턴스를 거쳐 CPU·메모리를 나눠 쓴다.
 * 교사 비밀번호 해시는 password.ts의 passwordGate를 따로 쓴다.
 */
export const hashGate = createGate(HASH_CONCURRENCY, HASH_QUEUE);
