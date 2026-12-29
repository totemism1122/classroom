import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONVERT_QUEUE_OPTIONS } from "@/modules/files/convert-queue";
import { serveOneJob, type ServeOptions } from "../../worker/src/converter-server";
import { ACCEPT_TIMEOUT_MS, clearExchange, ConverterUnavailableError, createConverter, exchangeConverter, RESULT_TIMEOUT_MS } from "../../worker/src/exchange";
import { ConvertError, runWithTimeout, type SofficePaths } from "../../worker/src/soffice";

// worker와 converter 컨테이너가 교환 폴더로 작업을 주고받는 규칙(ADR 0032). 양쪽을 한 프로세스에서 돌리고 soffice만 가짜로 바꾼다.
// 컨테이너 경계(권한·네트워크·재시작)는 CI의 tests/container가 확인한다.
const PDF = "%PDF-1.4\n% 가짜 변환 결과\n";
let root: string;
let exchange: string;
let workRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "classroom-exchange-"));
  exchange = join(root, "exchange");
  workRoot = join(root, "work");
  mkdirSync(exchange);
  mkdirSync(workRoot);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const jobs = () => readdirSync(exchange);

function workerPaths(content = "원본 바이트"): SofficePaths {
  const dir = mkdtempSync(join(root, "files-"));
  writeFileSync(join(dir, "input.docx"), content);
  return { inputPath: join(dir, "input.docx"), outDir: join(dir, "out"), profileDir: join(dir, "profile"), homeDir: join(dir, "home"), tmpDir: join(dir, "tmp") };
}

const writePdf: ServeOptions["convert"] = async (paths) => {
  mkdirSync(paths.outDir, { recursive: true });
  writeFileSync(join(paths.outDir, "input.pdf"), PDF);
};
const serve = (options: Partial<ServeOptions> = {}) => serveOneJob(exchange, { convert: writePdf, workRoot, killAll: () => {}, pollMs: 20, ...options });
const ask = (paths: SofficePaths, options = {}) => exchangeConverter(exchange, { acceptMs: 2_000, resultMs: 4_000, pollMs: 20, ...options })(paths);

/** worker가 넘긴 것처럼 교환 폴더에 작업 하나를 만든다. */
function handJob(name = "job-1") {
  const dir = join(exchange, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "input.docx"), "원본");
  return dir;
}
const resultOf = (dir: string) => JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as { status: string; message?: string };

describe("교환 폴더 왕복", () => {
  it("변환기는 입력 복사본 하나만 작업 폴더에서 보고, worker는 결과를 자기 작업 폴더로 복사한 뒤 교환 폴더를 지운다", async () => {
    const paths = workerPaths();
    const seen: SofficePaths[] = [];
    await Promise.all([
      ask(paths),
      serve({
        convert: async (job, signal) => {
          seen.push(job);
          expect(job.inputPath.startsWith(workRoot)).toBe(true);
          expect(readFileSync(job.inputPath, "utf8")).toBe("원본 바이트");
          await writePdf(job, signal);
        },
      }),
    ]);
    expect(seen).toHaveLength(1);
    expect(readFileSync(join(paths.outDir, "input.pdf"), "utf8")).toBe(PDF);
    expect(jobs()).toEqual([]);
  });

  it("남은 프로세스를 죽인 뒤에 결과를 읽는다", async () => {
    const paths = workerPaths();
    await Promise.all([
      ask(paths),
      // killAll 시점에 결과를 바꿔치기해도 읽기는 그 뒤다(= 죽인 뒤에는 바꿀 프로세스가 없다).
      serve({ killAll: () => writeFileSync(join(workRoot, readdirSync(workRoot)[0], "out", "input.pdf"), "%PDF-죽인 뒤\n") }),
    ]);
    expect(readFileSync(join(paths.outDir, "input.pdf"), "utf8")).toBe("%PDF-죽인 뒤\n");
  });

  it.each(["timeout", "exit", "spawn"] as const)("변환 실패(%s)는 같은 이유의 ConvertError가 된다", async (reason) => {
    const failing = serve({ convert: async () => Promise.reject(new ConvertError(reason, "이유 한 줄")) });
    await expect(ask(workerPaths())).rejects.toMatchObject({ name: "ConvertError", reason, message: expect.stringContaining("이유 한 줄") });
    await failing;
    expect(jobs()).toEqual([]);
  });
});

describe("변환기가 없거나 죽었을 때", () => {
  it("접수가 없으면 ConverterUnavailableError(재시도 대상)와 로그 한 줄", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(ask(workerPaths(), { acceptMs: 100 })).rejects.toBeInstanceOf(ConverterUnavailableError);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain("변환기가 응답하지 않습니다");
    expect(jobs()).toEqual([]);
  });

  it("접수 뒤 결과가 없으면 timeout(failed)", async () => {
    const never = ask(workerPaths(), { resultMs: 200 });
    for (let i = 0; i < 100 && jobs().length === 0; i++) await sleep(10);
    writeFileSync(join(exchange, jobs()[0], "accepted"), "");
    await expect(never).rejects.toMatchObject({ name: "ConvertError", reason: "timeout" });
  });

  it("접수만 되고 결과가 없는 작업은 다음 시작 때 중단됨으로 남기고, 다시 변환하지 않는다", async () => {
    const stale = handJob("stale");
    writeFileSync(join(stale, "accepted"), "");
    handJob("fresh");
    const converted: string[] = [];
    await serve({ convert: async (paths, signal) => { converted.push(readFileSync(paths.inputPath, "utf8")); await writePdf(paths, signal); } });
    expect(resultOf(stale).status).toBe("interrupted");
    expect(resultOf(join(exchange, "fresh")).status).toBe("ok");
    expect(converted).toHaveLength(1);
  });

  it("변환 도중 작업 폴더가 사라지면 변환을 중단하고 아무것도 쓰지 않는다", async () => {
    const dir = handJob();
    const killAll = vi.fn();
    let aborted = false;
    await serve({
      killAll,
      convert: (_paths, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => { aborted = true; reject(new ConvertError("exit", "중단")); });
          rmSync(dir, { recursive: true, force: true });
        }),
    });
    expect(aborted).toBe(true);
    expect(killAll).toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  });

  it("중단 신호를 받으면 실행 중인 프로세스를 죽인다", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const started = Date.now();
    await expect(
      runWithTimeout(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH ?? "" }, cwd: root, timeoutMs: 20_000, signal: abort.signal }),
    ).rejects.toBeInstanceOf(ConvertError);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("worker 시작 때 교환 폴더를 비운다", async () => {
    handJob("a");
    writeFileSync(join(exchange, "stray"), "x");
    await clearExchange(exchange);
    expect(jobs()).toEqual([]);
  });
});

describe("결과를 믿지 않는다", () => {
  const output = (make: (outDir: string) => void): ServeOptions["convert"] => async (paths) => make(paths.outDir);
  const cases: [string, ServeOptions["convert"]][] = [
    ["링크", output((outDir) => { mkdirSync(outDir, { recursive: true }); writeFileSync(join(root, "secret"), PDF); symlinkSync(join(root, "secret"), join(outDir, "input.pdf")); })],
    ["out 폴더가 링크", output((outDir) => { mkdirSync(join(root, "elsewhere")); writeFileSync(join(root, "elsewhere", "input.pdf"), PDF); rmSync(outDir, { recursive: true, force: true }); symlinkSync(join(root, "elsewhere"), outDir); })],
    ["FIFO", output((outDir) => { mkdirSync(outDir, { recursive: true }); spawnSync("mkfifo", [join(outDir, "input.pdf")]); })],
    ["너무 큰 파일", output((outDir) => { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, "input.pdf"), PDF.repeat(10)); })],
    ["출력 없음", output(() => {})],
  ];

  it.skipIf(process.platform === "win32").each(cases)("변환기 쪽: %s은 output 오류이고 결과 파일을 넘기지 않는다", async (_name, convert) => {
    const dir = handJob();
    await serve({ convert, maxBytes: 64 });
    expect(resultOf(dir).status).toBe("output");
    expect(existsSync(join(dir, "result.pdf"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("worker 쪽: 결과가 링크이거나 너무 크면 복사하지 않는다", async () => {
    for (const [make, maxBytes] of [
      [(target: string) => symlinkSync(join(root, "secret"), target), 1024],
      [(target: string) => writeFileSync(target, PDF.repeat(10)), 64],
    ] as const) {
      writeFileSync(join(root, "secret"), PDF);
      const paths = workerPaths();
      const pending = ask(paths, { maxBytes });
      for (let i = 0; i < 100 && jobs().length === 0; i++) await sleep(10);
      const dir = join(exchange, jobs()[0]);
      make(join(dir, "result.pdf"));
      writeFileSync(join(dir, "result.json"), JSON.stringify({ status: "ok" }));
      await expect(pending).rejects.toMatchObject({ reason: "output" });
      expect(existsSync(join(paths.outDir, "input.pdf"))).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")("변환기가 넘기는 파일은 worker가 읽을 수 있는 0644다", async () => {
    const dir = handJob();
    chmodSync(exchange, 0o700);
    const previous = process.umask(0); // 변환기는 umask 0으로 돈다(작업 폴더를 soffice uid에 열기 위해서)
    try {
      await serve();
    } finally {
      process.umask(previous);
    }
    for (const name of ["accepted", "result.json", "result.pdf"]) expect(statSync(join(dir, name)).mode & 0o777, name).toBe(0o644);
    expect(statSync(join(workRoot, "job-1")).mode & 0o777).toBe(0o777);
  });
});

describe("실행 방식 선택과 시간 여유", () => {
  it("CONVERTER_DIR이 없는 운영 이미지의 worker는 시작을 거부한다", () => {
    expect(() => createConverter({ CLASSROOM_RUNTIME: "production-image" })).toThrow("CONVERTER_DIR");
    expect(createConverter({})).toBeTypeOf("function");
    expect(createConverter({ CLASSROOM_RUNTIME: "production-image", CONVERTER_DIR: "/exchange" })).toBeTypeOf("function");
  });

  it("접수 대기와 결과 대기의 합은 큐 만료보다 짧다", () => {
    expect([ACCEPT_TIMEOUT_MS, RESULT_TIMEOUT_MS]).toEqual([60_000, 150_000]);
    expect(ACCEPT_TIMEOUT_MS + RESULT_TIMEOUT_MS).toBeLessThan(CONVERT_QUEUE_OPTIONS.expireInSeconds! * 1000);
  });

  // converter 이미지는 tsx 없이 `node converter-main.ts`로 돈다: 타입만 지우면 실행되는 문법이어야 한다.
  it("변환기 코드는 Node의 타입 제거만으로 불러올 수 있다", () => {
    const url = new URL("../../worker/src/converter-server.ts", import.meta.url).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)})`], { encoding: "utf8", env: process.env });
    expect(run.stderr).not.toContain("Error");
    expect(run.status).toBe(0);
  });
});
