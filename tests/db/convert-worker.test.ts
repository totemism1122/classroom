import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { CONVERT_QUEUE, enqueueConvert } from "@/modules/files/convert-queue";
import { releaseBlob } from "@/modules/files/refs";
import { isStorageKey, newStorageKey, pathForKey } from "@/modules/files/storage";
import { convertBlob } from "../../worker/src/convert-job";
import { ConverterUnavailableError } from "../../worker/src/exchange";
import { deleteOrphanBlobs, failStaleQueued, isForeignKeyViolation, ORPHAN_AGE_MS, removeStaleFiles, requeueQueued, runMaintenance } from "../../worker/src/maintenance";
import { CONVERT_CONCURRENCY, startWorker } from "../../worker/src/queue";
import { ConvertError, type Converter, type SofficePaths } from "../../worker/src/soffice";
import { makeWorld, type World } from "./support/builders";
import { resetDb, resetRuntime } from "./support/reset";

// 변환 worker(ADR 0018, #48): 작업 한 건의 상태 전이, 큐 연결(실제 pg-boss), 고아 정리. 변환 실행부는 주입한 가짜이고 진짜 soffice는 tests/unit/worker-soffice.test.ts가 본다.
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PDF = Buffer.from("%PDF-1.4\n% 가짜 변환 결과\n");
const HOUR = 3_600_000;

let world: World;
let filesDir: string;

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "classroom-worker-db-"));
  vi.stubEnv("FILES_DIR", filesDir);
  await resetDb();
  world = await makeWorld();
});
afterAll(async () => {
  // enqueueConvert가 만든 app 쪽 pg-boss 연결을 닫는다(시험 전용: app에는 닫는 경로가 없다).
  const sender = (globalThis as { convertBoss?: Promise<PgBoss> }).convertBoss;
  if (sender) await (await sender).stop({ graceful: false });
  await db.$disconnect();
  vi.unstubAllEnvs();
  rmSync(filesDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetRuntime();
  rmSync(filesDir, { recursive: true, force: true });
  mkdirSync(filesDir, { recursive: true });
});

type BlobSpec = { status?: "none" | "queued" | "ready" | "failed"; mime?: string; originalName?: string; createdAt?: Date; previewKey?: string | null; bytes?: Buffer };

/** 디스크에 원본 파일을 쓰고 file_blobs 행을 만든다. */
async function makeBlob({ status = "queued", mime = DOCX, originalName = "sample.docx", createdAt, previewKey = null, bytes = Buffer.from("원본 바이트") }: BlobSpec = {}) {
  const storageKey = newStorageKey();
  const path = pathForKey(storageKey);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return db.fileBlob.create({
    data: { storageKey, originalName, mime, size: bytes.length, sha256: "0".repeat(64), status, previewKey, createdAt, createdByTeacherId: world.teacherA.id },
  });
}

const storedFiles = () =>
  readdirSync(filesDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
const convertDirs = () => (existsSync(join(filesDir, ".tmp")) ? readdirSync(join(filesDir, ".tmp")).filter((name) => name.startsWith("convert-")) : []);

const writeOutput = async (paths: SofficePaths, content: Buffer | string = PDF) => {
  await mkdir(paths.outDir, { recursive: true });
  await writeFile(join(paths.outDir, "input.pdf"), content);
};
const okConverter: Converter = (paths) => writeOutput(paths);

describe("변환 작업: 상태 전이", () => {
  it("converter가 접수하지 않으면 failed로 끝내지 않고 던진다: blob은 queued로 남는다 (ADR 0032)", async () => {
    const blob = await makeBlob();
    await expect(convertBlob(blob.id, async () => Promise.reject(new ConverterUnavailableError()))).rejects.toBeInstanceOf(ConverterUnavailableError);
    expect((await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).status).toBe("queued");
    expect(convertDirs()).toEqual([]);
  });

  it("queued → ready: 변환본을 서버 키로 저장하고 preview_key를 채운다. 원본·작업 폴더 정리", async () => {
    const blob = await makeBlob();
    const seen: SofficePaths[] = [];
    const outcome = await convertBlob(blob.id, async (paths) => {
      seen.push(paths);
      expect(readFileSync(paths.inputPath, "utf8")).toBe("원본 바이트");
      await writeOutput(paths);
    });
    expect(outcome).toBe("ready");
    const row = await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } });
    expect(row.status).toBe("ready");
    expect(isStorageKey(row.previewKey!)).toBe(true);
    expect(row.previewKey).not.toBe(row.storageKey);
    expect(readFileSync(pathForKey(row.previewKey!)).equals(PDF)).toBe(true);
    expect(readFileSync(pathForKey(row.storageKey), "utf8")).toBe("원본 바이트"); // 원본은 그대로
    expect(convertDirs()).toEqual([]);
    expect(storedFiles()).toHaveLength(2);
    expect(seen).toHaveLength(1);
  });

  it("입력 파일 이름은 형식에 따른 고정 이름이다 (원본 이름의 경로 조작이 soffice에 닿지 않는다)", async () => {
    const evil = await makeBlob({ originalName: "../../etc/evil\r\n.docx" });
    const sheet = await makeBlob({ mime: XLSX, originalName: "성적.xlsx" });
    const inputs: string[] = [];
    const record: Converter = async (paths) => {
      inputs.push(paths.inputPath);
      for (const dir of [paths.outDir, paths.profileDir, paths.homeDir, paths.tmpDir, paths.inputPath]) {
        expect(dir.startsWith(join(filesDir, ".tmp", "convert-"))).toBe(true); // 모두 저장 볼륨 .tmp의 작업 폴더 안
      }
      await writeOutput(paths);
    };
    await convertBlob(evil.id, record);
    await convertBlob(sheet.id, record);
    expect(inputs.map((path) => basename(path))).toEqual(["input.docx", "input.xlsx"]);
  });

  it("동시에 도는 두 작업은 작업 폴더·프로필이 서로 다르다", async () => {
    const [a, b] = [await makeBlob(), await makeBlob()];
    const profiles: string[] = [];
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const converter: Converter = async (paths) => {
      profiles.push(paths.profileDir);
      if (++arrived === 2) release();
      await both; // 둘 다 변환 중인 상태에서 끝낸다
      await writeOutput(paths);
    };
    await Promise.all([convertBlob(a.id, converter), convertBlob(b.id, converter)]);
    expect(new Set(profiles).size).toBe(2);
    expect(await db.fileBlob.count({ where: { status: "ready" } })).toBe(2);
    expect(convertDirs()).toEqual([]);
  });

  it.each([
    ["시간 초과", () => Promise.reject(new ConvertError("timeout", "시간 초과"))],
    ["soffice 오류", () => Promise.reject(new ConvertError("exit", "종료 코드 1"))],
    ["예상 밖 오류", () => Promise.reject(new Error("EACCES"))],
    ["출력이 없음", () => Promise.resolve()],
  ] as const)("변환 실패(%s)는 failed로 끝나고 작업 폴더·변환본이 남지 않는다 (재시도하지 않는다)", async (_name, behave) => {
    const blob = await makeBlob();
    const converter: Converter = () => behave();
    expect(await convertBlob(blob.id, converter)).toBe("failed");
    expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "failed", previewKey: null });
    expect(convertDirs()).toEqual([]);
    expect(storedFiles()).toEqual([pathForKey(blob.storageKey)]);
  });

  it.each([
    ["pdf가 아닌 출력", (paths: SofficePaths) => writeOutput(paths, "<html>not a pdf</html>")],
    ["빈 출력", (paths: SofficePaths) => writeOutput(paths, "")],
    ["출력이 폴더", async (paths: SofficePaths) => void (await mkdir(join(paths.outDir, "input.pdf"), { recursive: true }))],
    [
      "출력이 다른 파일을 가리키는 링크",
      async (paths: SofficePaths) => {
        await mkdir(paths.outDir, { recursive: true });
        const secret = join(filesDir, "secret.pdf");
        writeFileSync(secret, PDF);
        try {
          symlinkSync(secret, join(paths.outDir, "input.pdf"));
        } catch {
          await writeOutput(paths, "링크를 만들 수 없는 환경: 일반 가짜 출력"); // 권한이 없는 환경(윈도우)은 pdf 아닌 출력으로 대신한다
        }
      },
    ],
  ])("이상한 변환 결과(%s)는 failed", async (_name, produce) => {
    const blob = await makeBlob();
    expect(await convertBlob(blob.id, produce)).toBe("failed");
    expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "failed", previewKey: null });
    expect(storedFiles().filter((path) => !path.endsWith("secret.pdf"))).toEqual([pathForKey(blob.storageKey)]);
  });

  it("queued가 아니거나 없는 blob은 변환기를 부르지 않고 건너뛴다 (중복 작업)", async () => {
    const converter = vi.fn(okConverter);
    const blobs = [await makeBlob({ status: "none" }), await makeBlob({ status: "ready", previewKey: newStorageKey() }), await makeBlob({ status: "failed" })];
    for (const blob of blobs) expect(await convertBlob(blob.id, converter)).toBe("skipped");
    expect(await convertBlob("00000000-0000-4000-8000-000000000000", converter)).toBe("skipped");
    expect(converter).not.toHaveBeenCalled();
    expect((await db.fileBlob.findMany({ orderBy: { createdAt: "asc" } })).map((row) => row.status)).toEqual(["none", "ready", "failed"]);
  });

  it("변환 대상이 아닌 형식은 failed", async () => {
    const blob = await makeBlob({ mime: "application/pdf", originalName: "a.pdf" });
    expect(await convertBlob(blob.id, vi.fn(okConverter))).toBe("failed");
  });

  it("원본 파일이 디스크에 없으면 failed", async () => {
    const blob = await makeBlob();
    rmSync(pathForKey(blob.storageKey));
    const converter = vi.fn(okConverter);
    expect(await convertBlob(blob.id, converter)).toBe("failed");
    expect(converter).not.toHaveBeenCalled();
  });

  it("변환하는 사이 blob이 지워지면 변환본을 남기지 않고 건너뛴다", async () => {
    const blob = await makeBlob();
    const converter: Converter = async (paths) => {
      await writeOutput(paths);
      await db.fileBlob.delete({ where: { id: blob.id } }); // 고아 정리·삭제 요청이 그 사이에 끼어든 경우
    };
    expect(await convertBlob(blob.id, converter)).toBe("skipped");
    expect(await db.fileBlob.count()).toBe(0);
    expect(storedFiles()).toEqual([pathForKey(blob.storageKey)]); // 변환본은 지워졌다(원본 파일은 이 시험이 지우지 않았다)
    expect(convertDirs()).toEqual([]);
  });
});

describe("큐 연결 (실제 pg-boss)", () => {
  /** worker를 띄우고 fn을 돌린 뒤 정리한다. 큐 작업은 app 쪽 enqueueConvert로 넣어 app→worker 전체 길을 탄다. */
  async function withWorker(options: { converter: Converter; concurrency?: number }, run: (boss: PgBoss) => Promise<void>) {
    const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, max: 4 });
    boss.on("error", (error) => console.error(error));
    await boss.start();
    try {
      await startWorker(boss, { ...options, pollingIntervalSeconds: 0.5 });
      await run(boss);
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  }
  async function waitFor(done: () => Promise<boolean>, what: string, ms = 30_000) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`시간 안에 끝나지 않았다: ${what}`);
  }
  const allDone = (count: number) => async () => (await db.fileBlob.count({ where: { status: { in: ["ready", "failed"] } } })) === count;
  /** 동시에 실행 중인 변환 수를 재는 가짜 변환기 */
  const metered = () => {
    const state = { active: 0, max: 0, calls: 0 };
    const converter: Converter = async (paths) => {
      state.calls++;
      state.max = Math.max(state.max, ++state.active);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await writeOutput(paths);
      state.active--;
    };
    return { state, converter };
  };

  it("app이 넣은 작업을 worker가 받아 ready로 만든다", async () => {
    const blob = await makeBlob();
    const { converter, state } = metered();
    await withWorker({ converter }, async () => {
      await enqueueConvert(blob.id);
      await waitFor(allDone(1), "변환");
    });
    expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "ready" });
    expect(state.calls).toBe(1);
  });

  // worker/src/index.ts는 간격을 넘기지 않는다. 다른 시험은 모두 간격을 넘기므로 이 경로만 따로 본다(이슈 182: undefined가 pg-boss 검사에 걸려 worker가 시작하지 못했다).
  it("운영 진입점처럼 확인 간격 없이도 시작한다", async () => {
    const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, max: 4 });
    boss.on("error", (error) => console.error(error));
    await boss.start();
    try {
      await expect(startWorker(boss, { converter: metered().converter })).resolves.toBeUndefined();
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  });

  it("동시 실행 수는 한 번에 CONVERT_CONCURRENCY건이다", async () => {
    expect(CONVERT_CONCURRENCY).toBe(1);
    const blobs = [await makeBlob(), await makeBlob(), await makeBlob()];
    const { converter, state } = metered();
    await withWorker({ converter }, async () => {
      for (const blob of blobs) await enqueueConvert(blob.id);
      await waitFor(allDone(3), "변환 3건");
    });
    expect(state.calls).toBe(3);
    expect(state.max, "동시에 실행된 변환 수").toBe(1);
  });

  it("동시성 설정은 그 수만큼만 받는다 (4건을 넣어도 2건까지)", async () => {
    const blobs = [await makeBlob(), await makeBlob(), await makeBlob(), await makeBlob()];
    const { converter, state } = metered();
    await withWorker({ converter, concurrency: 2 }, async () => {
      for (const blob of blobs) await enqueueConvert(blob.id);
      await waitFor(allDone(4), "변환 4건");
    });
    expect(state.max).toBeLessThanOrEqual(2);
  });

  it("변환 실패는 failed로 기록하고 작업을 다시 시도하지 않는다", async () => {
    const blob = await makeBlob();
    const converter = vi.fn<Converter>(() => Promise.reject(new ConvertError("timeout", "시간 초과")));
    await withWorker({ converter }, async () => {
      await enqueueConvert(blob.id);
      await waitFor(allDone(1), "실패 기록");
      await new Promise((resolve) => setTimeout(resolve, 1_500)); // 재시도가 있었다면 이 사이에 불린다
    });
    expect(await db.fileBlob.findUniqueOrThrow({ where: { id: blob.id } })).toMatchObject({ status: "failed" });
    expect(converter).toHaveBeenCalledTimes(1);
  });

  it("같은 blob의 작업은 대기·실행 중에 하나뿐이다 (중복 등록은 무시)", async () => {
    const blob = await makeBlob();
    await enqueueConvert(blob.id);
    const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, max: 2 });
    await boss.start();
    try {
      expect(await boss.send(CONVERT_QUEUE, { blobId: blob.id }, { singletonKey: blob.id }), "두 번째 등록").toBeNull();
      expect(await boss.send(CONVERT_QUEUE, { blobId: (await makeBlob()).id }, { singletonKey: "다른 키" }), "다른 blob은 등록된다").not.toBeNull();
    } finally {
      await boss.stop({ graceful: true, timeout: 10_000 });
    }
  });

  it("blobId가 올바르지 않은 작업은 변환기를 부르지 않고 끝난다", async () => {
    const converter = vi.fn(okConverter);
    await withWorker({ converter }, async (boss) => {
      const id = await boss.send(CONVERT_QUEUE, { blobId: "../../x" });
      await waitFor(async () => (await boss.getJobById(CONVERT_QUEUE, id!))?.state === "completed", "작업 종료");
    });
    expect(converter).not.toHaveBeenCalled();
  });
});

describe("고아 blob 정리", () => {
  const refBy = async (blobId: string) => {
    const material = await db.material.create({ data: { courseId: world.courseA.id, category: "document", title: "자료" } });
    return db.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "첨부", blobId } });
  };
  const old = () => new Date(Date.now() - 25 * HOUR);

  it("24시간이 지났고 참조가 없는 행만 지우고, 파일(원본·변환본)은 커밋 뒤에 지운다", async () => {
    const previewKey = newStorageKey();
    mkdirSync(dirname(pathForKey(previewKey)), { recursive: true });
    writeFileSync(pathForKey(previewKey), PDF);
    await makeBlob({ createdAt: old(), status: "ready", previewKey }); // 지워질 고아(원본·변환본 파일 포함)
    const orphanNew = await makeBlob({ createdAt: new Date() });
    const referencedOld = await makeBlob({ createdAt: old() });
    await refBy(referencedOld.id);

    await runMaintenance({ send: vi.fn() });

    expect(await db.fileBlob.findMany({ select: { id: true }, orderBy: { id: "asc" } })).toEqual(
      [{ id: orphanNew.id }, { id: referencedOld.id }].sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(storedFiles().sort()).toEqual([pathForKey(orphanNew.storageKey), pathForKey(referencedOld.storageKey)].sort());
  });

  it("다른 트랜잭션이 잠근 행(새 참조를 추가하는 중)은 건너뛴다", async () => {
    const blob = await makeBlob({ createdAt: old() });
    const material = await db.material.create({ data: { courseId: world.courseA.id, category: "document", title: "자료" } });
    await db.$transaction(async (tx) => {
      await tx.materialFile.create({ data: { materialId: material.id, kind: "pdf", title: "첨부", blobId: blob.id } }); // FK 검사가 blob 행에 KEY SHARE를 건다(미커밋)
      expect(await deleteOrphanBlobs(db)).toEqual([]);
    });
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(1);
  });

  it("문장 시작 뒤에 커밋된 참조는 23503으로 거절되고, 오류 없이 빈 목록으로 끝나며 행은 그대로다 (다음 주기에 다시)", async () => {
    const blob = await makeBlob({ createdAt: old() });
    let swept: unknown;
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1`; // 이 트랜잭션의 스냅숏을 고정한다
        await refBy(blob.id); // 다른 연결이 그 뒤에 참조를 커밋한다: 정리 문장의 NOT EXISTS는 옛 스냅숏이라 이 참조를 못 본다
        swept = await deleteOrphanBlobs(tx);
      },
      { isolationLevel: "RepeatableRead" },
    );
    expect(swept).toEqual([]);
    expect(await db.fileBlob.count({ where: { id: blob.id } })).toBe(1);
    expect(await db.materialFile.count({ where: { blobId: blob.id } })).toBe(1);
  });

  it("isForeignKeyViolation은 실제 23503을 알아보고 다른 오류는 알아보지 않는다", async () => {
    const blob = await makeBlob();
    await refBy(blob.id);
    const fkError = await db.$queryRaw`DELETE FROM file_blobs WHERE id = ${blob.id}::uuid`.then(
      () => null,
      (error: unknown) => error,
    );
    expect(fkError).not.toBeNull();
    expect(isForeignKeyViolation(fkError)).toBe(true);
    expect(isForeignKeyViolation(new Error("연결 끊김"))).toBe(false);
    const syntaxError = await db.$queryRawUnsafe("SELEC 1").then(() => null, (error: unknown) => error);
    expect(isForeignKeyViolation(syntaxError)).toBe(false);
  });

  it("해제 절차(releaseBlob)로 이미 지워진 blob은 정리 대상이 아니다", async () => {
    const blob = await makeBlob({ createdAt: old() });
    expect(await releaseBlob(db, blob.id)).toHaveLength(1);
    expect(await deleteOrphanBlobs()).toEqual([]);
  });
});

describe("고아 파일 정리", () => {
  const ago = (ms: number) => new Date(Date.now() - ms);
  const touch = (path: string, mtime: Date, content: string | Buffer = "x") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    utimesSync(path, mtime, mtime);
  };
  const keyFile = (mtime: Date) => {
    const key = newStorageKey();
    touch(pathForKey(key), mtime);
    return key;
  };

  it(".tmp의 24시간 지난 항목(업로드 도중 죽은 임시 파일, 남은 변환 작업 폴더)만 지운다", async () => {
    const tmp = join(filesDir, ".tmp");
    touch(join(tmp, "upload-old"), ago(25 * HOUR));
    touch(join(tmp, "upload-new"), ago(1 * HOUR));
    touch(join(tmp, "convert-old", "input.docx"), ago(25 * HOUR));
    utimesSync(join(tmp, "convert-old"), ago(25 * HOUR), ago(25 * HOUR));
    touch(join(tmp, "convert-new", "input.docx"), ago(1 * HOUR));
    const result = await removeStaleFiles();
    expect(result.tmp).toBe(2);
    expect(readdirSync(tmp).sort()).toEqual(["convert-new", "upload-new"]);
  });

  it("DB 행 없이 남은 확정 파일만 지운다 (행이 가리키는 원본·변환본, 새 파일, 키 모양이 아닌 파일은 둔다)", async () => {
    const stale = ago(25 * HOUR);
    const orphan = keyFile(stale);
    const fresh = keyFile(ago(1 * HOUR));
    const previewKey = keyFile(stale);
    const owner = await makeBlob({ status: "ready", previewKey });
    utimesSync(pathForKey(owner.storageKey), stale, stale);
    const stray = join(filesDir, "ab", "notes.txt");
    touch(stray, stale);
    const outside = join(filesDir, "README");
    touch(outside, stale);

    const result = await removeStaleFiles();

    expect(result.unreferenced).toBe(1);
    expect(existsSync(pathForKey(orphan))).toBe(false);
    for (const kept of [pathForKey(fresh), pathForKey(previewKey), pathForKey(owner.storageKey), stray, outside]) expect(existsSync(kept), kept).toBe(true);
  });

  it("기준 시각을 넘겨 24시간 경계를 확인한다", async () => {
    const key = keyFile(new Date());
    expect((await removeStaleFiles(new Date(Date.now() + ORPHAN_AGE_MS - 60_000))).unreferenced).toBe(0);
    expect((await removeStaleFiles(new Date(Date.now() + ORPHAN_AGE_MS + 60_000))).unreferenced).toBe(1);
    expect(existsSync(pathForKey(key))).toBe(false);
  });

  it("저장 폴더가 아직 없어도 오류 없이 끝난다", async () => {
    rmSync(filesDir, { recursive: true, force: true });
    expect(await removeStaleFiles()).toEqual({ tmp: 0, unreferenced: 0 });
  });
});

describe("변환 대기 점검", () => {
  const at = (ms: number) => new Date(Date.now() - ms);

  it("24시간이 넘도록 queued인 blob은 failed로 바꾸고, 그보다 어린 queued·다른 상태는 건드리지 않는다", async () => {
    const stuck = await makeBlob({ createdAt: at(25 * HOUR) });
    const waiting = await makeBlob({ createdAt: at(1 * HOUR) });
    const done = await makeBlob({ status: "ready", createdAt: at(25 * HOUR), previewKey: newStorageKey() });
    expect(await failStaleQueued()).toBe(1);
    const status = async (id: string) => (await db.fileBlob.findUniqueOrThrow({ where: { id } })).status;
    expect([await status(stuck.id), await status(waiting.id), await status(done.id)]).toEqual(["failed", "queued", "ready"]);
  });

  it("5분이 지난 queued를 다시 등록한다 (작업이 이미 있으면 singletonKey가 막는다)", async () => {
    const lost = await makeBlob({ createdAt: at(10 * 60_000) });
    await makeBlob({ createdAt: at(60_000) }); // 업로드 직후: 아직 등록 중일 수 있다
    await makeBlob({ createdAt: at(25 * HOUR) }); // 너무 오래됨: failed 처리 대상
    await makeBlob({ status: "none", createdAt: at(10 * 60_000) });
    const send = vi.fn();
    expect(await requeueQueued({ send })).toBe(1);
    expect(send).toHaveBeenCalledWith(CONVERT_QUEUE, { blobId: lost.id }, { singletonKey: lost.id });
  });

  it("runMaintenance는 한 단계가 실패해도 나머지를 계속한다", async () => {
    const stuck = await makeBlob({ createdAt: at(25 * HOUR) });
    const material = await db.material.create({ data: { courseId: world.courseA.id, category: "document", title: "자료" } });
    await db.materialFile.create({ data: { materialId: material.id, kind: "docx", title: "첨부", blobId: stuck.id } }); // 참조 중이라 고아 정리 대상이 아니다
    const lost = await makeBlob({ createdAt: at(10 * 60_000) });
    const send = vi.fn().mockRejectedValue(new Error("큐 연결 끊김"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runMaintenance({ send });
      expect(errors).toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
    expect((await db.fileBlob.findUniqueOrThrow({ where: { id: stuck.id } })).status).toBe("failed");
    expect(send).toHaveBeenCalledWith(CONVERT_QUEUE, { blobId: lost.id }, { singletonKey: lost.id });
  });
});
