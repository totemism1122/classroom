import { spawnSync } from "node:child_process";

// Windows에서 PATH의 bash는 WSL일 수 있어 Git for Windows의 bash만 쓴다. 없으면 undefined.
export function findBash(): string | undefined {
  const candidates = process.platform === "win32" ? ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"] : ["bash"];
  return candidates.find((bash) => spawnSync(bash, ["-c", "exit 0"]).status === 0);
}

// 셸 스크립트에 넘기는 경로는 슬래시로 쓴다(Git bash가 C:/... 형태를 이해한다).
export const posix = (p: string) => p.replace(/\\/g, "/");
