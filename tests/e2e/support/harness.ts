import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasListener } from "./ports";
import { killTreeSync, terminateTree } from "./process-tree";

const root = join(import.meta.dirname, "..", "..", "..");
const OUTPUT_TAIL_BYTES = 16 * 1024;
const SHUTDOWN_GRACE_MS = 5000; // db-server가 postgres를 정상 종료하는 데 걸리는 시간보다 넉넉히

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

// 상태 코드와 응답 헤더를 돌려준다. 연결 실패·시간 초과는 status 0. 프록시의 자체 서명 인증서는 insecure로 받아들인다(브라우저 쪽은 ignoreHTTPSErrors).
export function httpProbe(url: string, options: { insecure?: boolean } = {}): Promise<{ status: number; headers: IncomingHttpHeaders }> {
  return new Promise((resolve) => {
    const request = (url.startsWith("https:") ? httpsRequest : httpRequest)(url, { rejectUnauthorized: !options.insecure, timeout: 3000 }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve({ status: 0, headers: {} }));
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
  private finished = false;

  constructor() {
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

  private send(line: string): void {
    this.reaper.stdin?.write(`${line}\n`);
  }

  spawn(name: string, command: string, args: string[], options: SpawnOptions = {}): Tracked {
    const verbose = process.env.E2E_VERBOSE === "1";
    const child = nodeSpawn(command, args, {
      cwd: root,
      env: { ...process.env, ...options.env },
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
      // 항상 detached. POSIX는 새 프로세스 그룹이라 그룹 전체에 신호를 보낼 수 있다.
      // Windows에서 detached가 아니면 Node가 자식을 job object에 넣어, 하네스가 죽을 때 OS가 직계 자식만 먼저 죽인다. 그러면 postgres의 --forkaux 같은
      // 손자(job 밖)는 고아로 남고, 정리를 reaper가 하는지 OS가 하는지도 구분되지 않는다. detached로 두면 정리는 항상 우리 코드(taskkill /T)가 한다.
      detached: true,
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

  // 종료 코드는 셸 관례(128 + 신호 번호). SIGBREAK(Windows Ctrl+Break)는 번호가 21이다.
  installSignalHandlers(): void {
    const exitCodes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, SIGBREAK: 149 } as const;
    let stopping = false;
    for (const [signal, code] of Object.entries(exitCodes) as [keyof typeof exitCodes, number][]) {
      process.on(signal, () => {
        if (stopping) {
          // 정리 중에 한 번 더 받으면 기다리지 않고 강제로 끝낸다.
          this.dispose();
          process.exit(code);
        }
        stopping = true;
        void this.shutdown().finally(() => process.exit(code));
      });
    }
    process.on("exit", () => this.dispose()); // process.exit()를 어디서 부르든 마지막 안전망
  }

  // 정상·실패·신호 경로의 정리. 살아 있는 서비스를 비동기로 정중히 끝낸 뒤(POSIX: SIGTERM, 시간 제한 후 SIGKILL) 임시 폴더를 지운다.
  async shutdown(): Promise<void> {
    await Promise.all(
      this.tracked
        .filter((t) => t.exitCode() === undefined && t.child.pid)
        .reverse()
        .map((t) => terminateTree(t.child.pid!, t.exited, SHUTDOWN_GRACE_MS)),
    );
    this.finish();
  }

  // 동기 즉시 정리. exit 핸들러와 두 번째 신호에서만 쓴다. 이미 끝난 자식은 건너뛴다(pid가 재사용됐다면 남의 프로세스를 죽이게 된다).
  dispose(): void {
    for (const t of [...this.tracked].reverse()) {
      if (t.exitCode() === undefined && t.child.pid) killTreeSync(t.child.pid);
    }
    this.finish();
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    try {
      rmSync(this.runDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      this.send("clear");
    } catch {
      /* 지우지 못한 폴더는 등록된 채로 두어 감시자가 한 번 더 시도한다 */
    }
    this.reaper.stdin?.end();
  }
}
