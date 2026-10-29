import { spawnSync } from "node:child_process";

const isWindows = process.platform === "win32";

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // 있지만 권한이 없는 경우
  }
}

// POSIX: 그룹(pid가 리더)에 구성원이 남아 있는가. 리더가 먼저 끝나도 자손이 남아 있으면 true다(리더가 죽어도 그룹 번호는 구성원이 있는 동안 재사용되지 않는다).
// Windows: 프로세스 그룹이 없어 pid 자신만 본다.
export function isGroupAlive(pid: number): boolean {
  if (isWindows) return isAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    /* 이미 없음 */
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// pid와 그 자손을 끝낸다. 동기라서 exit 핸들러와 감시자(reaper)에서도 쓴다.
// 하네스는 서비스를 detached(새 프로세스 그룹·세션)로 띄운다. 그래서 POSIX는 그룹 전체에 신호를 보내고, Windows는 taskkill /T가 부모-자식 관계를 따라간다.
// 호출하는 쪽이 "이미 끝난 자식"의 pid를 넘기면 안 된다(pid가 재사용됐다면 남의 프로세스를 죽인다). Harness가 종료를 확인한 자식은 건너뛴다.
// graceMs > 0이면 POSIX에서 SIGTERM을 먼저 보내고 그만큼 기다린다. 그 대기는 이벤트 루프를 막으므로 자식이 이 프로세스의 자식이면
// 좀비를 거두지 못해 항상 끝까지 기다린다 → 하네스의 정상 경로는 terminateTree(비동기)를 쓰고, 이 함수는 감시자처럼 자식이 아닌 경우에만 grace를 준다.
export function killTreeSync(pid: number, graceMs = 0): void {
  if (isWindows) {
    if (isAlive(pid)) spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  if (!isGroupAlive(pid)) return;
  if (graceMs > 0) {
    signalGroup(pid, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (isGroupAlive(pid) && Date.now() < deadline) sleepSync(50);
  }
  signalGroup(pid, "SIGKILL"); // 리더가 끝났어도 그룹에 남은 자손을 정리한다
}

// 이 프로세스의 자식 트리를 정상 경로에서 끝낸다. POSIX: SIGTERM → 리더가 끝나거나 graceMs가 지날 때까지 비동기로 기다림 → 남은 그룹을 SIGKILL.
// Windows에는 정리 신호가 없으므로 바로 강제 종료한다.
export async function terminateTree(pid: number, exited: Promise<unknown>, graceMs: number): Promise<void> {
  if (isWindows) {
    killTreeSync(pid);
    return;
  }
  if (!isGroupAlive(pid)) return;
  signalGroup(pid, "SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, graceMs)))]);
  clearTimeout(timer);
  killTreeSync(pid);
}
