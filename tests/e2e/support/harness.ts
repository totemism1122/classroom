import { spawn as nodeSpawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { hasListener } from "./ports";
import { killTreeSync, terminateTree } from "./process-tree";

const root = join(import.meta.dirname, "..", "..", "..");
const OUTPUT_TAIL_BYTES = 16 * 1024;
const SHUTDOWN_GRACE_MS = 5000; // db-server가 postgres를 정상 종료하는 데 걸리는 시간보다 넉넉히

// 시험 시계 변수(ADR 0025 4절)는 하네스가 그 서비스에 명시해서 준 경우에만 자식에게 간다. 셸에 남은 값이 기본 앱·DB·프록시·Playwright로 새지 않게 상속분에서 지운다.
// 운영 표지(CLASSROOM_RUNTIME)·SITE_DOMAIN도 같이 지운다: 개발 셸이 .env를 읽어 둔 경우 시계 가드(운영 설정이면 거부)에 걸리지 않게 하되, 앱은 하네스가 준 환경만 본다.
const CLOCK_ENV = ["E2E_CLOCK_FILE", "E2E_CLOCK_DB_TOKEN", "SITE_DOMAIN", "CLASSROOM_RUNTIME"];
export function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of CLOCK_ENV) if (extra[name] === undefined) delete env[name];
  return env;
}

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
  /**
   * 출력을 캡처하지 않고 이 프로세스의 터미널(콘솔)에 그대로 잇는다(Playwright 보고서용). Windows에서는 detached·런처 없이 하네스와 같은 콘솔에 붙은 채 띄운다:
   * 숨은 새 콘솔 아래에서는 WebKit 시험이 3배 느려졌고(같은 코드, ipad 9개가 36~37초 → 72~78초) 상속한 콘솔 핸들도 쓸 수 없다. 대신 하네스의 job object 안에
   * 들어가므로 하네스가 죽으면 OS가 먼저 러너를 끝낸다(자손 정리는 reaper의 taskkill /T와 Playwright 자체의 종료 처리에 기댄다).
   */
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

// detached로 띄운다. POSIX는 새 프로세스 그룹이라 그룹 전체에 신호를 보낼 수 있다.
// Windows에서 detached가 아니면 Node가 자식을 job object에 넣어, 하네스가 죽을 때 OS가 직계 자식만 먼저 죽인다. 그러면 postgres의 --forkaux 같은
// 손자(job 밖)는 고아로 남고, 정리를 reaper가 하는지 OS가 하는지도 구분되지 않는다. detached로 두면 정리는 항상 우리 코드(taskkill /T)가 한다.
// 다만 Windows의 detached 프로세스는 콘솔이 없어 그 아래의 콘솔 프로그램이 새 창을 만들므로, 런처(win-launcher.mjs)를 거쳐 숨은 콘솔을 준다.
function spawnDetached(command: string, args: string[], options: { env?: SpawnOptions["env"]; stdio: StdioOptions }): ChildProcess {
  const { env, stdio } = options;
  const base = { cwd: root, env: childEnv(env), stdio, windowsHide: true };
  if (process.platform === "win32") {
    return nodeSpawn(process.execPath, [join(import.meta.dirname, "win-launcher.mjs"), command, ...args], { ...base, detached: true });
  }
  return nodeSpawn(command, args, { ...base, detached: true });
}

// E2E 한 번의 실행이 띄우는 모든 프로세스와 임시 폴더의 소유자.
// 정상 종료·실패·신호(SIGINT 등)·강제 종료 어느 경우에도 자손까지 정리한다(이슈 #17).
// 정리는 동기여야 한다: 신호·exit 핸들러 안에서도, 감시자에서도 돌아야 하기 때문이다.
export class Harness {
  readonly runDir: string;
  private readonly logDir: string | undefined;
  private readonly reaper: ChildProcess;
  private readonly tracked: Tracked[] = [];
  private finished = false;
  private closing = false;

  constructor() {
    this.runDir = mkdtempSync(join(tmpdir(), "classroom-e2e-"));
    const logDir = process.env.E2E_LOG_DIR;
    this.logDir = logDir ? resolve(root, logDir) : undefined;
    if (this.logDir) mkdirSync(this.logDir, { recursive: true });
    // 감시자는 하네스와 별개 프로세스(POSIX: 새 세션)로 둔다. 하네스가 죽어도 살아서 EOF를 받아야 한다.
    this.reaper = spawnDetached(process.execPath, ["--import", "tsx", join(import.meta.dirname, "reaper.ts")], { stdio: ["pipe", "ignore", "ignore"] });
    this.reaper.on("error", () => {});
    this.reaper.stdin?.on("error", () => {}); // 감시자가 먼저 죽어도 하네스는 계속 간다
    this.reaper.unref();
    this.send(`dir ${this.runDir}`);
  }

  private send(line: string): void {
    this.reaper.stdin?.write(`${line}\n`);
  }

  spawn(name: string, command: string, args: string[], options: SpawnOptions = {}): Tracked {
    if (this.closing) throw new Error(`정리가 시작된 뒤에는 ${name}을(를) 띄울 수 없습니다.`);
    const verbose = process.env.E2E_VERBOSE === "1";
    const child = options.inherit
      ? nodeSpawn(command, args, { cwd: root, env: childEnv(options.env), stdio: "inherit", detached: process.platform !== "win32" })
      : spawnDetached(command, args, { env: options.env, stdio: ["ignore", "pipe", "pipe"] });

    // E2E_LOG_DIR이 있으면 서비스 출력을 끝부분만이 아니라 전부 <이름>.log에 남긴다(줄마다 시각을 붙여 Playwright trace와 맞춰 볼 수 있다).
    // 시험이 재시도로 통과해도 남는다: 간헐 실패의 서버 쪽 증거는 실패한 첫 시도 때의 출력뿐이다(이슈 #78).
    const logFile = this.logDir && !options.inherit ? join(this.logDir, `${name.replace(/[^\w가-힣-]+/g, "-")}.log`) : undefined;
    let tail = "";
    let logFailed = false;
    const writeLog = (line: string) => {
      if (!logFile || logFailed || line.trim() === "") return;
      try {
        appendFileSync(logFile, `${new Date().toISOString()} ${line.replace(/\r$/, "")}\n`);
      } catch (error) {
        logFailed = true; // 파일을 쓰지 못해도(디스크·권한) 하네스는 계속 간다. 한 번만 알린다.
        process.stderr.write(`[harness] ${name} 출력을 ${logFile}에 쓰지 못했습니다: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    };
    // 파이프 조각은 줄 중간에서 끊길 수 있으므로 스트림마다 아직 끝나지 않은 줄을 모아 두었다가 줄바꿈이 오면 한 줄로 쓴다.
    const capturer = () => {
      let partial = "";
      const decoder = new StringDecoder("utf8"); // 조각 경계에서 잘린 멀티바이트 문자(한글)를 이어 붙인다
      return {
        push: (chunk: Buffer) => {
          const text = decoder.write(chunk);
          tail = (tail + text).slice(-OUTPUT_TAIL_BYTES);
          if (verbose) for (const line of text.split("\n")) if (line.trim() !== "") process.stderr.write(`[${name}] ${line}\n`);
          const lines = (partial + text).split("\n");
          partial = lines.pop() ?? "";
          for (const line of lines) writeLog(line);
        },
        flush: () => {
          writeLog(partial + decoder.end());
          partial = "";
        },
      };
    };
    const out = capturer();
    const err = capturer();
    child.stdout?.on("data", out.push);
    child.stderr?.on("data", err.push);
    child.on("close", () => {
      out.flush();
      err.flush();
    });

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
    this.closing = true;
    // 띄운 순서의 역순으로 하나씩 끝낸다: Playwright → 프록시 → 앱 → DB. 클라이언트가 먼저 사라져야 DB가 새 연결(backend)을 띄우는 도중에 끝나
    // 고아 프로세스를 남기지 않는다.
    for (const t of [...this.tracked].reverse()) {
      if (t.exitCode() === undefined && t.child.pid) await terminateTree(t.child.pid, t.exited, SHUTDOWN_GRACE_MS);
    }
    this.finish();
  }

  // 동기 즉시 정리. exit 핸들러와 두 번째 신호에서만 쓴다. 이미 끝난 자식은 건너뛴다(pid가 재사용됐다면 남의 프로세스를 죽이게 된다).
  dispose(): void {
    this.closing = true;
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
