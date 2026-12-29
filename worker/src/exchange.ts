import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ConvertError, sofficeConverter, type Converter } from "./soffice.ts";

// worker와 converter 컨테이너가 작업을 주고받는 교환 폴더(ADR 0032). 이 파일은 worker 쪽과 양쪽이 같이 쓰는 값이고, converter 쪽은 converter-server.ts다.
//   <교환 폴더>/<uuid>/input.docx|xlsx  worker가 임시 이름으로 쓰고 rename
//                      accepted         converter가 접수
//                      result.pdf       converter가 임시 이름으로 쓰고 rename
//                      result.json      마지막에 rename
// converter 이미지는 `node`가 타입만 지워 실행하므로 node 내장 모듈만 가져온다.

/** soffice 한 번의 시간 제한. */
export const CONVERT_TIMEOUT_MS = 120_000;
/** 변환본 크기 상한. 원본 상한(50MiB)의 몇 배를 넘는 출력은 이상으로 본다. */
export const MAX_PREVIEW_BYTES = 200 * 1024 * 1024;
/** worker가 접수를 기다리는 시간. 접수 대기 + 결과 대기는 큐 만료(300초)보다 짧아야 한다. */
export const ACCEPT_TIMEOUT_MS = 60_000;
/** 접수 뒤 결과를 기다리는 시간. */
export const RESULT_TIMEOUT_MS = CONVERT_TIMEOUT_MS + 30_000;
export const POLL_MS = 500;

export const ACCEPTED = "accepted";
export const RESULT = "result.json";
export const OUTPUT = "result.pdf";

export type JobResult = { status: "ok" } | { status: ConvertError["reason"]; message: string };

/** converter가 접수하지 않았다(떠 있지 않다). 문서 탓이 아니므로 failed로 끝내지 않고 다시 시도한다. */
export class ConverterUnavailableError extends Error {
  constructor() {
    super("변환기가 접수하지 않았습니다.");
    this.name = "ConverterUnavailableError";
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const exists = (path: string) => access(path).then(() => true, () => false);

/** 같은 폴더의 임시 이름에 쓰고 rename한다: 읽는 쪽은 덜 쓴 파일을 보지 않는다. 0644(상대 컨테이너가 읽는다). */
export async function writeAtomic(path: string, data: string): Promise<void> {
  await writeFile(`${path}.tmp`, data, { mode: 0o644 });
  await rename(`${path}.tmp`, path);
}

/**
 * 믿지 않는 파일을 복사한다. 링크를 따라가지 않고(FIFO에 매달리지도 않게 O_NONBLOCK) 일반 파일이며 maxBytes 이하일 때만 옮긴다.
 * 아니면 ConvertError("output").
 */
export async function copyUntrusted(from: string, to: string, maxBytes: number): Promise<void> {
  const invalid = (why: string) => new ConvertError("output", `변환 결과를 받을 수 없습니다: ${why}`);
  const source = await open(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch((error: NodeJS.ErrnoException) => {
    throw invalid(error.code ?? error.message);
  });
  try {
    if (!(await source.stat()).isFile()) throw invalid("일반 파일이 아닙니다.");
    const target = await open(to, "w", 0o644);
    try {
      const chunk = Buffer.alloc(1024 * 1024);
      for (let total = 0; ; ) {
        const { bytesRead } = await source.read(chunk, 0, chunk.length);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw invalid("크기 상한을 넘습니다.");
        await target.writeFile(chunk.subarray(0, bytesRead));
      }
    } catch (error) {
      await rm(to, { force: true });
      throw error;
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

async function waitFor<T>(check: () => Promise<T | undefined>, timeoutMs: number, pollMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found !== undefined || Date.now() >= deadline) return found;
    await sleep(pollMs);
  }
}

async function readResult(dir: string): Promise<JobResult | undefined> {
  try {
    const handle = await open(join(dir, RESULT), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      return JSON.parse(await handle.readFile("utf8")) as JobResult;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ConvertError("output", "변환 결과 파일을 읽을 수 없습니다.");
  }
}

export type ExchangeOptions = { acceptMs?: number; resultMs?: number; pollMs?: number; maxBytes?: number };

/** 교환 폴더로 converter에게 맡기는 Converter. 결과는 sofficeConverter와 같이 `<outDir>/input.pdf`다. */
export function exchangeConverter(
  root: string,
  { acceptMs = ACCEPT_TIMEOUT_MS, resultMs = RESULT_TIMEOUT_MS, pollMs = POLL_MS, maxBytes = MAX_PREVIEW_BYTES }: ExchangeOptions = {},
): Converter {
  return async ({ inputPath, outDir }) => {
    const dir = join(root, randomUUID());
    const input = join(dir, basename(inputPath)); // 고정 이름(input.docx·input.xlsx). 원본 이름·DB id는 넘기지 않는다.
    try {
      await mkdir(dir);
      await copyFile(inputPath, `${input}.tmp`);
      await rename(`${input}.tmp`, input);

      const accepted = await waitFor(async () => ((await exists(join(dir, ACCEPTED))) || (await exists(join(dir, RESULT))) ? true : undefined), acceptMs, pollMs);
      if (!accepted) {
        console.error("[worker] 변환기가 응답하지 않습니다. `docker compose ps converter`와 `docker compose logs converter`를 확인하세요.");
        throw new ConverterUnavailableError();
      }
      const result = await waitFor(() => readResult(dir), resultMs, pollMs);
      if (!result) throw new ConvertError("timeout", `변환기가 ${resultMs}ms 안에 결과를 내지 않았습니다.`);
      if (result.status !== "ok") throw new ConvertError(result.status, result.message);

      await mkdir(outDir, { recursive: true });
      await copyUntrusted(join(dir, OUTPUT), join(outDir, "input.pdf"), maxBytes);
    } finally {
      // converter가 같은 순간에 파일을 쓸 수 있어 다시 시도한다. 남아도 다음 worker 시작이 지운다.
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error) => console.error("[worker] 교환 폴더를 지우지 못했습니다:", error.message));
    }
  };
}

export async function clearExchange(root: string): Promise<void> {
  for (const name of await readdir(root)) await rm(join(root, name), { recursive: true, force: true, maxRetries: 3 });
}

/** CONVERTER_DIR이 있으면 converter에게 맡기고, 없으면 soffice를 직접 돌린다(맥 개발). 운영 이미지에서 직접 실행은 격리가 없으므로 거부한다. */
export function createConverter(env: Partial<Record<string, string>>): Converter {
  if (env.CONVERTER_DIR) return exchangeConverter(env.CONVERTER_DIR);
  if (env.CLASSROOM_RUNTIME === "production-image") throw new Error("CONVERTER_DIR이 설정되지 않았습니다(ADR 0032).");
  return sofficeConverter({ timeoutMs: CONVERT_TIMEOUT_MS });
}
