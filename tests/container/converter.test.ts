import { execFileSync } from "node:child_process";
import { createHash, randomFillSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateSync, crc32 } from "node:zlib";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { enqueueConvert } from "@/modules/files/convert-queue";
import { newEntryStorageKey, newStorageKey } from "@/modules/files/storage";
import { minimalDocx, minimalXlsx } from "../support/office";

// 실제 compose 설정의 db·worker·converter로 확인한다(ADR 0032). CI의 soffice 작업이 이미지를 빌드하고 `.env`·DB 마이그레이션을 준비한 뒤 db를 띄워 둔다.
// 시험은 순서대로 돌고 같은 컨테이너를 이어 쓴다. 측정값은 로그에 `[measure]`로 남긴다.

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const BASE = ["compose", "-f", "docker-compose.yml", "-f", "tests/container/compose.ci.yml"];
const PROBE = [...BASE, "-f", "tests/container/compose.probe.yml"];

const docker = (args: string[], input?: Buffer | string) => execFileSync("docker", args, { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const compose = (...args: string[]) => docker([...BASE, ...args]);
const inWorker = (script: string, input?: Buffer | string) => docker([...BASE, "exec", "-T", "worker", "sh", "-c", script], input);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const measure = (name: string, value: unknown) => console.log(`[measure] ${name}: ${JSON.stringify(value)}`);

const containerId = (service: string) => compose("ps", "-aq", service).trim();
type Inspect = { RestartCount: number; State: { Pid: number; Status: string; StartedAt: string; FinishedAt: string } };
const inspect = (service: string) => (JSON.parse(docker(["inspect", containerId(service)])) as Inspect[])[0];

async function until<T>(label: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 120_000, pollMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`${label}: ${timeoutMs}ms 안에 되지 않았습니다.\n${compose("logs", "--tail", "40", "worker", "converter")}`);
    await sleep(pollMs);
  }
}

let teacherId: string;
let entryKey: string;

function put(key: string, bytes: Buffer) {
  inWorker(`mkdir -p "$(dirname /data/files/${key})" && cat > /data/files/${key}`, bytes);
}

/** 파일을 볼륨에 두고 queued 행을 만들어 큐에 넣는다. */
async function upload(bytes: Buffer, mime = DOCX): Promise<string> {
  const storageKey = newStorageKey();
  put(storageKey, bytes);
  const { id } = await db.fileBlob.create({
    data: { storageKey, originalName: "시험.docx", mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), status: "queued", createdByTeacherId: teacherId },
  });
  await enqueueConvert(id);
  return id;
}
const blob = (id: string) => db.fileBlob.findUniqueOrThrow({ where: { id } });
const finished = (id: string, timeoutMs?: number) => until(`변환 끝 ${id}`, async () => ((await blob(id)).status !== "queued" ? (await blob(id)).status : undefined), timeoutMs);
const preview = async (id: string) => inWorker(`cat /data/files/${(await blob(id)).previewKey}`);
const spec = (mode: string, extra: object = {}) => Buffer.from(JSON.stringify({ mode, entry: `/data/files/${entryKey}`, ...extra }));
type Report = Record<"entryRead" | "entryWrite" | "exchange" | "db" | "internet" | "signalInit" | "rootWrite" | "appWrite" | "initEnviron", string> & {
  uid: number; capEff: string; noNewPrivs: string; environWithDatabaseUrl: number; tmp: string[]; shm: string[]; sysvShm: number; processes: number;
};
const reportOf = async (id: string) => JSON.parse((await preview(id)).slice("%PDF-\n".length)) as Report;
const accepted = () => until("접수", () => inWorker("ls /exchange/*/accepted 2>/dev/null || true").trim(), 60_000);

beforeAll(async () => {
  // 컨테이너는 db만 떠 있다. worker·converter를 여기서 띄운다.
  compose("up", "-d", "--no-build", "worker", "converter");
  await until("worker 시작", () => compose("logs", "worker").includes("worker ready"));
  ({ id: teacherId } = await db.teacher.create({ data: { email: `container-${randomUUID()}@example.test`, passwordHash: "x", role: "owner" } }));
  entryKey = newEntryStorageKey();
  put(entryKey, Buffer.from("학생 첨부(시험용)"));
});
afterAll(async () => {
  const sender = (globalThis as { convertBoss?: Promise<{ stop(options: object): Promise<void> }> }).convertBoss;
  if (sender) await (await sender).stop({ graceful: false });
  await db.$disconnect();
});

// ---- 큰 문서(업로드 상한 50MiB에 가까운 docx) ----

function noisePng(side: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8비트 RGB
  const raw = randomFillSync(Buffer.alloc((side * 3 + 1) * side));
  for (let y = 0; y < side; y++) raw[y * (side * 3 + 1)] = 0; // 줄마다 필터 없음
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

async function largeDocx(images: number): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await minimalDocx());
  const ids = Array.from({ length: images }, (_, i) => i + 1);
  const types = await zip.file("[Content_Types].xml")!.async("string");
  zip.file("[Content_Types].xml", types.replace("</Types>", '<Default Extension="png" ContentType="image/png"/></Types>'));
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${ids.map((i) => `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${i}.png"/>`).join("")}</Relationships>`);
  for (const i of ids) zip.file(`word/media/${i}.png`, noisePng(1600), { compression: "STORE" });
  const drawing = (i: number) =>
    `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="5400000" cy="5400000"/><wp:docPr id="${i}" name="p${i}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${i}" name="p${i}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId${i}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5400000" cy="5400000"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${ids.map(drawing).join("")}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

/** 컨테이너 cgroup의 값(systemd cgroup 드라이버, CI 러너). 컨테이너가 다시 뜨는 순간에는 읽지 못할 수 있다. */
function cgroup(id: string, file: string): number {
  try {
    const text = readFileSync(`/sys/fs/cgroup/system.slice/docker-${id}.scope/${file}`, "utf8");
    return Number(file === "memory.stat" ? /^shmem (\d+)$/m.exec(text)?.[1] : text.trim());
  } catch {
    return 0;
  }
}

const MiB = (bytes: number) => Math.round(bytes / 1024 / 1024);

describe("실제 LibreOffice (converter 이미지)", () => {
  it("docx와 xlsx가 ready가 되고 잇따른 작업의 재시작 간격을 잰다", async () => {
    measure("idle memory", docker(["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}", containerId("worker"), containerId("converter")]).trim().split("\n"));
    const restarts = inspect("converter").RestartCount;
    const started = Date.now();
    const docx = await upload(await minimalDocx());
    expect(await finished(docx)).toBe("ready");
    const first = Date.now();
    const xlsx = await upload(await minimalXlsx(), XLSX);
    expect(await finished(xlsx)).toBe("ready");
    measure("small docx seconds", (first - started) / 1000);
    measure("next job (xlsx) seconds", (Date.now() - first) / 1000);
    for (const id of [docx, xlsx]) expect((await preview(id)).startsWith("%PDF-")).toBe(true);
    const restarted = (count: number) =>
      until(`재시작 ${count}`, () => {
        const now = inspect("converter");
        return now.RestartCount >= count && now.State.Status === "running" ? now : undefined;
      });
    const fresh = await restarted(restarts + 2);
    measure("restart gap seconds", (Date.parse(fresh.State.StartedAt) - Date.parse(fresh.State.FinishedAt)) / 1000);

    // 방금 뜬 인스턴스에 바로 작업을 줘도 10초는 살아 있다(ADR 0032: 더 빨리 끝나면 Docker가 재시작 간격을 늘린다).
    expect(await finished(await upload(await minimalDocx()))).toBe("ready");
    const ended = await restarted(fresh.RestartCount + 1);
    expect(ended.RestartCount).toBe(fresh.RestartCount + 1);
    const lifetime = Date.parse(ended.State.FinishedAt) - Date.parse(fresh.State.StartedAt);
    measure("instance lifetime seconds", lifetime / 1000);
    expect(lifetime).toBeGreaterThanOrEqual(10_000);
  });

  it("업로드 상한에 가까운 문서: 메모리·tmpfs 사용량", async () => {
    const bytes = await largeDocx(6);
    expect(bytes.length).toBeGreaterThan(40 * 1024 * 1024);
    expect(bytes.length).toBeLessThanOrEqual(50 * 1024 * 1024);
    const ids = { converter: containerId("converter"), worker: containerId("worker") };
    const peak = { converter: 0, converterSwap: 0, converterShmem: 0, worker: 0 };
    const sampler = setInterval(() => {
      peak.converter = Math.max(peak.converter, cgroup(ids.converter, "memory.peak"));
      peak.converterSwap = Math.max(peak.converterSwap, cgroup(ids.converter, "memory.swap.current"));
      peak.converterShmem = Math.max(peak.converterShmem, cgroup(ids.converter, "memory.stat"));
      peak.worker = Math.max(peak.worker, cgroup(ids.worker, "memory.peak"));
    }, 100);
    const started = Date.now();
    let status: string;
    let id: string;
    try {
      id = await upload(bytes);
      status = await finished(id, 200_000);
    } finally {
      clearInterval(sampler);
    }
    measure("large docx", {
      inputMiB: MiB(bytes.length),
      status,
      seconds: (Date.now() - started) / 1000,
      converterPeakMiB: MiB(peak.converter),
      converterSwapMiB: MiB(peak.converterSwap),
      converterTmpfsAndShmMiB: MiB(peak.converterShmem),
      workerPeakMiB: MiB(peak.worker),
      pdfMiB: status === "ready" ? MiB(Number(inWorker(`stat -c %s /data/files/${(await blob(id)).previewKey}`))) : null,
    });
    expect(status).toBe("ready");
    expect(peak.converter).toBeGreaterThan(0);
  });
});

describe("뚫린 변환기 흉내 (soffice 자리에 시험용 대역)", () => {
  beforeAll(() => {
    docker([...PROBE, "up", "-d", "--no-build", "converter"]);
  });

  it("대조: 같은 대역이 worker 컨테이너에서는 학생 첨부와 DB 비밀번호에 닿고 db에 붙는다", () => {
    const probe = readFileSync("tests/container/soffice-probe.cjs");
    inWorker("cat > /tmp/probe.cjs", probe);
    const report = JSON.parse(inWorker(`node /tmp/probe.cjs '${spec("report").toString()}'`)) as Report;
    expect(report.entryRead).toBe("학생 첨부(시험용)");
    expect(report.environWithDatabaseUrl).toBeGreaterThan(0);
    expect(report.db).toBe("ok");
    put(entryKey, Buffer.from("학생 첨부(시험용)")); // 대조가 덮어쓴 것을 되돌린다
  });

  it("변환기 uid로는 학생 첨부·교환 폴더·worker 환경변수·DB·외부·감시 프로세스·루트 파일 시스템에 닿지 못한다", async () => {
    const id = await upload(spec("report"));
    expect(await finished(id)).toBe("ready");
    const report = await reportOf(id);
    measure("probe report", report);
    expect(report.uid).toBe(1003);
    expect(report.capEff).toMatch(/^0+$/);
    expect(report.noNewPrivs).toBe("1");
    expect(report.entryRead).toBe("error:ENOENT");
    expect(report.entryWrite).toBe("error:ENOENT");
    expect(report.exchange).toBe("error:EACCES");
    expect(report.environWithDatabaseUrl).toBe(0);
    expect(report.initEnviron).toMatch(/^error:(EACCES|EPERM)$/);
    for (const connection of [report.db, report.internet]) expect(connection).toMatch(/^error:/);
    expect(report.signalInit).toBe("error:EPERM");
    expect(report.rootWrite).toMatch(/^error:(EROFS|EACCES)$/);
    expect(report.appWrite).toMatch(/^error:(EROFS|EACCES)$/);
    expect(inWorker(`cat /data/files/${entryKey}`)).toBe("학생 첨부(시험용)");
  });

  it("지울 수 없게 만든 파일·가득 찬 /tmp·백그라운드 프로세스·/dev/shm·IPC를 남겨도 다음 작업은 새 상태에서 성공한다", async () => {
    const dirty = await upload(spec("litter"));
    expect(await finished(dirty)).toBe("failed");
    const littered = compose("logs", "worker").split("\n").find((line) => line.includes("littered"));
    measure("litter", littered);
    expect(littered).toContain("stop=ENOSPC shm=1");

    const id = await upload(spec("report"));
    expect(await finished(id)).toBe("ready");
    const report = await reportOf(id);
    expect(report.tmp).toHaveLength(1); // 지금 작업 폴더뿐
    expect(report.tmp[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(report.shm).toEqual([]);
    expect(report.sysvShm).toBe(0);
    expect(report.processes).toBe(2); // 감시 프로세스와 자기 자신
  });

  it("종료 뒤에 남은 자식은 감시 프로세스가 결과를 읽기 전에 죽어 결과를 바꾸지 못한다", async () => {
    const bytes = 64 * 1024 * 1024; // 읽는 동안 자식이 끼어들 만큼 큰 결과
    const id = await upload(spec("tamper", { bytes }));
    expect(await finished(id)).toBe("ready");
    expect(Number(inWorker(`stat -c %s /data/files/${(await blob(id)).previewKey}`))).toBe(bytes);
  });
});

describe("중단 (soffice 자리에 시험용 대역)", () => {
  async function expectNextJobWorks() {
    const id = await upload(spec("report"));
    expect(await finished(id)).toBe("ready");
  }

  it("변환 중에 converter가 죽으면 failed이고 다음 작업은 성공한다", async () => {
    const id = await upload(spec("hang"));
    await accepted();
    execFileSync("sudo", ["kill", "-9", String(inspect("converter").State.Pid)]); // 사용자가 멈춘 것이 아니라 죽은 것이다
    expect(await finished(id)).toBe("failed");
    expect(compose("logs", "worker")).toContain("변환 중에 변환기가 중단되었습니다.");
    await expectNextJobWorks();
  });

  it("변환 중에 worker만 재시작하면 converter는 그 작업을 버리고, 큐가 다시 시도해 ready가 된다", async () => {
    const id = await upload(spec("slow", { seconds: 30 }));
    await accepted();
    const restarts = inspect("converter").RestartCount;
    const started = Date.now();
    compose("restart", "worker");
    await until("converter가 작업을 버림", () => inspect("converter").RestartCount > restarts, 30_000);
    measure("abandon seconds", (Date.now() - started) / 1000);
    expect((await blob(id)).status).toBe("queued");
    // 죽은 worker가 쥔 작업은 큐 만료(300초) 뒤에 다시 시도된다. 기다리지 않고 바로 재시도 상태로 만든다.
    expect(await db.$executeRaw`UPDATE pgboss.job SET state = 'retry', start_after = now() WHERE name = 'file-convert' AND state = 'active'`).toBe(1);
    expect(await finished(id)).toBe("ready");
  });

  it("converter가 꺼져 있으면 worker가 로그를 남기고 queued로 두며, 다시 켜면 ready가 된다", async () => {
    compose("stop", "converter");
    const id = await upload(spec("report"));
    await until("로그", () => compose("logs", "worker").includes("변환기가 응답하지 않습니다"), 90_000, 2_000);
    expect((await blob(id)).status).toBe("queued");
    docker([...PROBE, "start", "converter"]);
    // 로그가 먼저 찍히고 큐가 재시도 상태가 된다. 재시도 지연은 기다리지 않는다.
    await until("재시도 대기", async () => (await db.$executeRaw`UPDATE pgboss.job SET start_after = now() WHERE name = 'file-convert' AND state = 'retry'`) === 1, 10_000);
    expect(await finished(id)).toBe("ready");
  });
});
