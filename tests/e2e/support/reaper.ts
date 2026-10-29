import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { killTreeSync } from "./process-tree";

// 하네스(scripts/e2e.ts)가 강제 종료돼 정리 코드를 못 돌렸을 때를 위한 감시자.
// 하네스가 stdin 파이프를 쥐고 있으므로, 하네스가 어떻게 죽든(TerminateProcess·SIGKILL 포함) OS가 파이프를 닫아 EOF가 온다.
// 그 순간 등록돼 있던 프로세스 트리를 끝내고 임시 폴더를 지운다. 하네스가 정상 정리를 마쳤으면 `clear`로 등록을 비워 아무것도 하지 않는다.
//
// 프로토콜(한 줄에 하나): `pid <n>` · `unpid <n>` · `dir <경로>` · `clear`

const pids: number[] = [];
const dirs = new Set<string>();

function sweep(): void {
  for (const pid of pids.reverse()) killTreeSync(pid, 3000);
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); // Windows는 방금 죽은 프로세스의 핸들이 늦게 풀린다
    } catch {
      /* 더 할 수 있는 일이 없다 */
    }
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const space = line.indexOf(" ");
  const command = space < 0 ? line : line.slice(0, space);
  const arg = space < 0 ? "" : line.slice(space + 1);
  if (command === "pid") pids.push(Number(arg));
  else if (command === "unpid") pids.splice(0, pids.length, ...pids.filter((pid) => pid !== Number(arg)));
  else if (command === "dir") dirs.add(arg);
  else if (command === "clear") {
    pids.length = 0;
    dirs.clear();
  }
});
lines.on("close", () => {
  sweep();
  process.exit(0);
});
