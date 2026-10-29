import { spawnSync } from "node:child_process";

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // 있지만 권한이 없는 경우
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// pid와 그 자손을 모두 끝낸다. 종료 중(signal·exit 핸들러, 감시자)에도 불려야 하므로 동기다.
// Windows: taskkill /T가 부모-자식 관계를 따라 트리를 끝낸다(부모가 먼저 죽은 뒤에는 관계가 끊겨 못 찾으므로 부모를 마지막까지 살려 두지 않는다).
// POSIX: 하네스가 서비스를 detached(새 프로세스 그룹)로 띄우므로 그룹 전체에 신호를 보낸다. 먼저 SIGTERM으로 정리할 기회를 주고 graceMs 뒤 SIGKILL.
export function killTreeSync(pid: number, graceMs = 5000): void {
  if (!isAlive(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal); // 그룹 리더가 아닌 경우
      } catch {
        /* 이미 없음 */
      }
    }
  };
  signalGroup("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (isAlive(pid) && Date.now() < deadline) sleepSync(50);
  signalGroup("SIGKILL"); // 리더가 끝나도 그룹에 남은 자손을 정리한다
}
