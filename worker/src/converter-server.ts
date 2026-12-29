import { copyFile, lstat, mkdir, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { ACCEPTED, copyUntrusted, exists, MAX_PREVIEW_BYTES, OUTPUT, POLL_MS, RESULT, sleep, writeAtomic, type JobResult } from "./exchange.ts";
import { ConvertError, type Converter, type SofficePaths } from "./soffice.ts";

// converter 컨테이너의 감시 프로세스(ADR 0032). 교환 폴더에서 작업 **한 건**을 받아 끝내고 돌아온다. 종료와 재시작은 converter-main.ts와 compose가 맡는다.
// 정리 코드는 두지 않는다: 컨테이너가 다시 뜨면 프로세스·/tmp·/dev/shm·IPC가 새것이다.

const INPUT = /^input\.(docx|xlsx)$/;

export type ServeOptions = {
  convert: (paths: SofficePaths, signal: AbortSignal) => ReturnType<Converter>;
  /** 작업 폴더를 만드는 곳(컨테이너의 tmpfs). */
  workRoot: string;
  /** 남은 프로세스를 모두 죽인다. 결과를 읽기 전에 부른다. */
  killAll: () => void;
  pollMs?: number;
  maxBytes?: number;
};

type Job = { name: string; input: string };

/** 접수만 되고 결과가 없는 작업(직전 실행이 죽었다)에 "중단됨"을 남긴다. 다시 변환하지 않는다: 메모리를 터뜨리는 문서가 되풀이된다. */
async function markInterrupted(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const dir = join(root, name);
    if (!(await exists(join(dir, ACCEPTED))) || (await exists(join(dir, RESULT)))) continue;
    await writeResult(dir, { status: "interrupted", message: "변환 중에 변환기가 중단되었습니다." });
  }
}

async function findJob(root: string): Promise<Job | undefined> {
  for (const name of await readdir(root)) {
    const files = await readdir(join(root, name)).catch((): string[] => []);
    const input = files.find((file) => INPUT.test(file));
    if (input && !files.includes(ACCEPTED) && !files.includes(RESULT)) return { name, input };
  }
}

const gone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** worker가 작업 폴더를 이미 지웠으면 쓰지 않고 넘어간다. */
async function writeResult(dir: string, result: JobResult): Promise<void> {
  await writeAtomic(join(dir, RESULT), JSON.stringify(result)).catch((error) => {
    if (!gone(error)) throw error;
  });
}

async function deliver(outDir: string, dir: string, maxBytes: number): Promise<void> {
  // out이 링크면 그 너머의 input.pdf를 읽게 된다(O_NOFOLLOW는 마지막 이름만 본다).
  if (!(await lstat(outDir).then((info) => info.isDirectory(), () => false))) throw new ConvertError("output", "출력 폴더가 없거나 폴더가 아닙니다.");
  await copyUntrusted(join(outDir, "input.pdf"), join(dir, `${OUTPUT}.tmp`), maxBytes);
  await rename(join(dir, `${OUTPUT}.tmp`), join(dir, OUTPUT));
}

export async function serveOneJob(root: string, { convert, workRoot, killAll, pollMs = POLL_MS, maxBytes = MAX_PREVIEW_BYTES }: ServeOptions): Promise<void> {
  await markInterrupted(root);
  let job: Job | undefined;
  while (!(job = await findJob(root))) await sleep(pollMs);

  const dir = join(root, job.name);
  const input = join(dir, job.input);
  const work = join(workRoot, job.name);
  const paths: SofficePaths = {
    inputPath: join(work, job.input),
    outDir: join(work, "out"),
    profileDir: join(work, "profile"),
    homeDir: join(work, "home"),
    tmpDir: join(work, "tmp"),
  };
  try {
    await writeAtomic(join(dir, ACCEPTED), "");
  } catch (error) {
    if (gone(error)) return;
    throw error;
  }

  // worker가 재시작해 작업 폴더를 지웠으면 더 돌릴 이유가 없다.
  const abandoned = new AbortController();
  const watcher = setInterval(() => void exists(input).then((there) => there || abandoned.abort()), pollMs);
  let result: JobResult = { status: "ok" };
  try {
    await mkdir(work);
    await copyFile(input, paths.inputPath);
    await convert(paths, abandoned.signal);
  } catch (error) {
    result = { status: error instanceof ConvertError ? error.reason : "spawn", message: error instanceof Error ? error.message : String(error) };
  } finally {
    clearInterval(watcher);
    killAll(); // 여기부터 작업 폴더를 바꿀 프로세스가 없다
  }
  if (abandoned.signal.aborted || !(await exists(input))) return;

  if (result.status === "ok") {
    try {
      await deliver(paths.outDir, dir, maxBytes);
    } catch (error) {
      if (!(error instanceof ConvertError)) {
        if (gone(error)) return;
        throw error;
      }
      result = { status: error.reason, message: error.message };
    }
  }
  await writeResult(dir, result);
  console.log(`[converter] 작업 끝: ${result.status}`);
}
