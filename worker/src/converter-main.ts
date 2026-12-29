import { tmpdir } from "node:os";
import { serveOneJob } from "./converter-server.ts";
import { CONVERT_TIMEOUT_MS, sleep } from "./exchange.ts";
import { sofficeConverter } from "./soffice.ts";

// converter 컨테이너의 PID 1(ADR 0032). 작업 한 건을 끝내면 종료하고 compose의 restart가 새 컨테이너 상태로 다시 띄운다.

/** soffice 전용 uid·gid(converter/Dockerfile). 감시 프로세스(root)와 교환 폴더(1001)에 닿지 못한다. */
const SOFFICE_USER = { uid: 1003, gid: 1003 };
/** Docker는 10초를 못 채우고 끝난 컨테이너의 재시작 간격을 늘린다. 여유를 둔다. */
const MIN_UPTIME_MS = 10_500;

async function main() {
  // kill(-1)은 PID 1이 아닌 곳에서는 그 사용자의 다른 프로세스까지 죽인다. 컨테이너 밖에서는 돌지 않는다.
  if (process.pid !== 1) throw new Error("converter는 컨테이너의 PID 1로만 실행합니다.");
  // PID 1은 처리기가 없는 신호를 무시한다. 중단된 작업은 다음 시작이 "중단됨"으로 남긴다.
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(1));
  process.umask(0); // tmpfs 작업 폴더를 soffice uid가 쓸 수 있게 한다(CHOWN 권한이 없다). 교환 폴더의 파일은 0644로 만든다.

  console.log("converter ready");
  await serveOneJob("/exchange", {
    convert: sofficeConverter({ timeoutMs: CONVERT_TIMEOUT_MS, runAs: SOFFICE_USER }),
    workRoot: tmpdir(),
    killAll: () => {
      try {
        process.kill(-1, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; // 남은 프로세스가 없다
      }
    },
  });
  await sleep(Math.max(0, MIN_UPTIME_MS - process.uptime() * 1000));
  process.exit(0);
}

main().catch((error) => {
  console.error("[converter] 실패:", error instanceof Error ? error.message : error);
  process.exit(1);
});
