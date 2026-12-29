import type { PgBoss, Queue } from "pg-boss";

// 변환 큐(ADR 0018 3절). app은 업로드 직후 여기로 작업을 넣고, worker가 같은 큐 이름·옵션으로 받아 LibreOffice로 변환한다.
// 정책 exclusive + singletonKey(blobId): 같은 blob의 작업은 대기·실행 중에 하나뿐이다. 업로드 직후 등록과 worker의 재등록(sweep)이 겹쳐도 중복 변환이 없다.
// 만료(expireInSeconds)는 변환 시간 제한(worker CONVERT_TIMEOUT_MS)보다 충분히 길어야 한다: 행 걸린 작업을 pg-boss가 되살리기 전에 worker가 먼저 끝낸다.

export const CONVERT_QUEUE = "file-convert";

export const CONVERT_QUEUE_OPTIONS: Omit<Queue, "name"> = {
  policy: "exclusive",
  // 변환 자체의 실패는 worker가 failed로 기록하고 작업을 끝낸다. 재시도는 DB 오류 같은 일시적 장애와 worker 중단용이다.
  retryLimit: 2,
  retryDelay: 30,
  retryBackoff: true,
  expireInSeconds: 300,
  deleteAfterSeconds: 24 * 3600,
};

export type ConvertJobData = { blobId: string };

const globalForBoss = globalThis as unknown as { convertBoss?: Promise<PgBoss> };

// app은 보내기만 한다: 감시·예약·등록부 기록은 worker의 몫이다. 연결은 2개면 충분하다.
// migrate: false(ADR 0030): 스키마는 배포 때 소유자가 만든다. 기본값이면 pg-boss가 `pgboss.bam`에 담긴 SQL을 이 접속 권한으로 실행한다.
function bossForSending(): Promise<PgBoss> {
  globalForBoss.convertBoss ??= (async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL이 설정되지 않았습니다.");
    const { PgBoss } = await import("pg-boss");
    const boss = new PgBoss({ connectionString, max: 2, supervise: false, schedule: false, registerInstance: false, migrate: false });
    boss.on("error", (error) => console.error("[files] pg-boss 오류:", error));
    await boss.start();
    await boss.createQueue(CONVERT_QUEUE, CONVERT_QUEUE_OPTIONS);
    return boss;
  })().catch((error) => {
    delete globalForBoss.convertBoss; // 다음 호출에서 다시 시도한다
    throw error;
  });
  return globalForBoss.convertBoss;
}

/** 변환 작업을 큐에 넣는다. 이미 같은 blob의 작업이 대기·실행 중이면 아무 일도 하지 않는다. */
export async function enqueueConvert(blobId: string): Promise<void> {
  const boss = await bossForSending();
  await boss.send(CONVERT_QUEUE, { blobId } satisfies ConvertJobData, { singletonKey: blobId });
}
