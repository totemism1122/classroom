import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasListener } from "./ports";
import { killTreeSync } from "./process-tree";

const root = join(import.meta.dirname, "..", "..", "..");
const OUTPUT_TAIL_BYTES = 16 * 1024;

export type Tracked = {
  name: string;
  child: ChildProcess;
  /** 지금까지 출력의 끝부분(실패 보고용). 상속 모드로 띄운 프로세스는 비어 있다. */
  output: () => string;
  /** 종료 코드. 아직 살아 있으면 undefined, 신호로 죽었으면 null. */
  exitCode: () => number | null | undefined;
  exited: Promise<number | null>;
};

export type SpawnOptions = {
  env?: Record<string, string | undefined>;
  /** 출력을 캡처하지 않고 이 프로세스의 터미널에 그대로 잇는다(Playwright 보고서용). */
  inherit?: boolean;
};

export const tcpConnectable = (port: number): Promise<boolean> => hasListener(port, "127.0.0.1");

// 상태 코드를 돌려준다. 연결 실패·시간 초과는 0. 프록시의 자체 서명 인증서는 insecure로 받아들인다(브라우저 쪽은 ignoreHTTPSErrors).
export function httpStatus(url: string, options: { insecure?: boolean } = {}): Promise<number> {
  return new Promise((resolve) => {
    const request = (url.startsWith("https:") ? httpsRequest : httpRequest)(url, { rejectUnauthorized: !options.insecure, timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(0));
    request.end();
  });
}

// E2E 한 번의 실행이 띄우는 모든 프로세스와 임시 폴더의 소유자.
// 정상 종료·실패·신호(SIGINT 등)·강제 종료 어느 경우에도 자손까지 정리한다(이슈 #17).
// 정리는 동기여야 한다: 신호·exit 핸들러 안에서도, 감시자에서도 돌아야 하기 때문이다.
export class Harness {
  readonly runDir: string;
  private readonly reaper: ChildProcess;
  private readonly tracked: Tracked[] = [];
  private disposed = false;

  private constructor() {
    this.runDir = mkdtempSync(join(tmpdir(), "classroom-e2e-"));
    // 감시자는 하네스와 별개 프로세스(POSIX: 새 세션)로 둔다. 하네스가 죽어도 살아서 EOF를 받아야 한다.
    this.reaper = nodeSpawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "reaper.ts")], {
      cwd: root,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    this.reaper.on("error", () => {});
    this.reaper.stdin?.on("error", () => {}); // 감시자가 먼저 죽어도 하네스는 계속 간다
    this.reaper.unref();
    this.send(`dir ${this.runDir}`);
  }

  static create(): Promise<Harness> {
    return Promise.resolve(new Harness());
  }

  private send(line: string): void {
    this.reaper.stdin?.write(`${line}\n`);
  }

  spawn(name: string, command: string, args: string[], options: SpawnOptions = {}): Tracked {
    const verbose = process.env.E2E_VERBOSE === "1";
    const child = nodeSpawn(command, args, {
      cwd: root,
      env: { ...process.env, ...options.env },
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      // POSIX에서는 새 프로세스 그룹으로 띄워 그룹 전체에 신호를 보낼 수 있게 한다. Windows는 taskkill /T가 트리를 따라간다.
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let tail = "";
    const capture = (chunk: Buffer) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-OUTPUT_TAIL_BYTES);
      if (verbose) for (const line of text.split("\n")) if (line.trim() !== "") process.stderr.write(`[${name}] ${line}\n`);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    let exitCode: number | null | undefined;
    const exited = new Promise<number | null>((resolve) => {
      const done = (code: number | null) => {
        if (exitCode !== undefined) return;
        exitCode = code;
        if (child.pid) this.send(`unpid ${child.pid}`);
        resolve(code);
      };
      child.on("exit", (code) => done(code));
      child.on("error", (error) => {
        tail += `\n실행하지 못했습니다: ${error.message}`;
        done(null);
      });
    });

    if (child.pid) this.send(`pid ${child.pid}`);
    const tracked: Tracked = { name, child, output: () => tail, exitCode: () => exitCode, exited };
    this.tracked.push(tracked);
    return tracked;
  }

  // check가 참이 될 때까지 기다린다. 프로세스가 먼저 죽으면 제한 시간을 기다리지 않고 바로, 어느 서비스가 왜 죽었는지 담아 실패한다.
  async waitReady(
    name: string,
    proc: Tracked,
    check: () => Promise<boolean>,
    options: { timeoutMs: number; intervalMs?: number },
  ): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const tailOf = () => (proc.output().trim() === "" ? "" : `\n--- ${name} 출력 끝부분 ---\n${proc.output().trim()}`);
    for (;;) {
      const code = proc.exitCode();
      if (code !== undefined) throw new Error(`${name}이(가) 준비되기 전에 종료됐습니다(종료 코드 ${code}).${tailOf()}`);
      if (await check()) return;
      if (Date.now() >= deadline) throw new Error(`${name}이(가) ${options.timeoutMs}ms 안에 준비되지 않았습니다.${tailOf()}`);
      await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 250));
    }
  }

  installSignalHandlers(): void {
    const abort = () => {
      this.dispose();
      process.exit(130);
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) process.on(signal, abort);
    process.on("exit", () => this.dispose()); // process.exit()를 어디서 부르든 마지막 안전망
  }

  // 멱등. 띄운 순서의 역순으로 트리를 끝내고 임시 폴더를 지운다.
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const { child } of [...this.tracked].reverse()) {
      if (!child.pid) continue;
      killTreeSync(child.pid);
      this.send(`unpid ${child.pid}`);
    }
    try {
      rmSync(this.runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      this.send("clear");
    } catch {
      /* 지우지 못한 폴더는 등록된 채로 두어 감시자가 한 번 더 시도한다 */
    }
    this.reaper.stdin?.end();
  }
}
