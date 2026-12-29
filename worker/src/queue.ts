import { PgBoss } from "pg-boss";
import { CONVERT_QUEUE, CONVERT_QUEUE_OPTIONS, type ConvertJobData } from "@/modules/files/convert-queue";
import { convertBlob } from "./convert-job";
import { runMaintenance } from "./maintenance";
import { startRetention } from "./retention";
import type { Converter } from "./soffice";

// 큐 연결: 변환 작업 받기, 주기 정리 예약.

export const MAINTENANCE_QUEUE = "file-maintenance";
const MAINTENANCE_CRON = "*/10 * * * *";

/**
 * LibreOffice 동시 실행 수. 한 번에 한 건만 돌린다: soffice 하나가 수백 MB를 쓰고 VPS(2vCPU·4GB)는 app·db와 나눠 쓴다.
 * 교사 업로드는 드물어 대기가 길어지지 않는다. pg-boss의 localConcurrency가 이 값만큼만 작업을 받는다.
 */
export const CONVERT_CONCURRENCY = 1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type WorkerOptions = {
  converter: Converter;
  concurrency?: number;
  /** 대기 중인 작업을 확인하는 간격(초). 기본 2초. */
  pollingIntervalSeconds?: number;
};

/** worker의 PgBoss. migrate: false(ADR 0030): 스키마는 배포 때 소유자가 만들고, `pgboss.bam`의 SQL을 실행하지 않는다. */
export function createWorkerBoss(connectionString: string): PgBoss {
  return new PgBoss({ connectionString, migrate: false });
}

export async function startWorker(boss: PgBoss, { converter, concurrency = CONVERT_CONCURRENCY, pollingIntervalSeconds = 2 }: WorkerOptions): Promise<void> {
  await boss.createQueue(CONVERT_QUEUE, CONVERT_QUEUE_OPTIONS);
  await boss.createQueue(MAINTENANCE_QUEUE, { policy: "exclusive", retryLimit: 0, expireInSeconds: 600 });

  await boss.work<ConvertJobData>(CONVERT_QUEUE, { localConcurrency: concurrency, pollingIntervalSeconds }, async ([job]) => {
    const blobId = job.data?.blobId;
    if (typeof blobId !== "string" || !UUID.test(blobId)) {
      console.error("[worker] blobId가 올바르지 않은 변환 작업을 버립니다.", job.id);
      return;
    }
    await convertBlob(blobId, converter);
  });

  await boss.work(MAINTENANCE_QUEUE, { pollingIntervalSeconds: 30 }, async () => {
    await runMaintenance(boss);
  });
  await boss.schedule(MAINTENANCE_QUEUE, MAINTENANCE_CRON);
  await startRetention(boss); // 하루 1회 보존 정리는 따로 둔 큐(ADR 0023 4절)
}
