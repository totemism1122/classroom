import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConvertError, MACRO_LOCKDOWN_XCU, sofficeArgs, sofficeConverter, type SofficePaths } from "../../worker/src/soffice";

// LibreOffice 실행부(ADR 0018 3절): 시간 제한·프로필 격리·매크로 금지·출력 경로 고정·환경 격리.
// 가짜 soffice(node 스크립트)로 실행부의 동작을 확인하고, 진짜 soffice가 있을 때만 실제 변환을 한다(없으면 건너뜀. CI check 잡은 설치한다).

let dir: string;
let counter = 0;

/** 작업 폴더 하나(작업마다 새 폴더: 프로필·출력이 서로 섞이지 않는다). 입력 파일 내용이 가짜 soffice의 동작을 정한다. */
function job(extension: "docx" | "xlsx", content: string | Buffer): SofficePaths {
  const work = join(dir, `job-${++counter}`);
  const paths: SofficePaths = {
    inputPath: join(work, `input.${extension}`),
    outDir: join(work, "out"),
    profileDir: join(work, "profile"),
    homeDir: join(work, "home"),
    tmpDir: join(work, "tmp"),
  };
  mkdirSync(work, { recursive: true });
  writeFileSync(paths.inputPath, content);
  return paths;
}

// 가짜 soffice: 마지막 인자(입력 파일)의 내용이 동작을 정한다. 받은 인자·환경·cwd를 outdir/seen.json에 남긴다.
const FAKE_SOFFICE = `
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const input = args[args.length - 1];
const outDir = args[args.indexOf("--outdir") + 1];
const mode = fs.readFileSync(input, "utf8").trim();
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "seen.json"), JSON.stringify({ args, env: process.env, cwd: process.cwd() }));
if (mode === "hang") {
  fs.writeFileSync(path.join(outDir, "pid"), String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === "fail") {
  console.error("boom");
  process.exit(3);
} else {
  fs.writeFileSync(path.join(outDir, path.basename(input, path.extname(input)) + ".pdf"), "%PDF-1.4\\n");
}
`;

let fakeScript: string;
const fake = (timeoutMs = 10_000) => sofficeConverter({ timeoutMs, bin: process.execPath, prefixArgs: [fakeScript] });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "classroom-soffice-"));
  fakeScript = join(dir, "fake-soffice.cjs");
  writeFileSync(fakeScript, FAKE_SOFFICE);
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("soffice 인자·프로필", () => {
  it("작업 전용 프로필(UserInstallation)·headless·고정 입출력 경로만 넘긴다", () => {
    const paths = job("docx", "ok");
    const args = sofficeArgs(paths);
    expect(args[0]).toBe(`-env:UserInstallation=${pathToFileURL(paths.profileDir).href}`);
    expect(args).toContain("--headless");
    expect(args.slice(args.indexOf("--convert-to"), args.indexOf("--convert-to") + 2)).toEqual(["--convert-to", "pdf"]);
    expect(args[args.indexOf("--outdir") + 1]).toBe(paths.outDir);
    expect(args.at(-1)).toBe(paths.inputPath);
  });

  it("매크로 보안 수준 최상과 매크로 실행 끔을 프로필에 미리 써 둔다", async () => {
    expect(MACRO_LOCKDOWN_XCU).toMatch(/MacroSecurityLevel"[^>]*><value>3<\/value>/);
    expect(MACRO_LOCKDOWN_XCU).toMatch(/DisableMacrosExecution"[^>]*><value>true<\/value>/);
    const paths = job("docx", "ok");
    await fake()(paths);
    expect(readFileSync(join(paths.profileDir, "user", "registrymodifications.xcu"), "utf8")).toBe(MACRO_LOCKDOWN_XCU);
  });

  it("작업마다 프로필 폴더가 다르다 (동시 실행이 서로의 프로필을 건드리지 않는다)", async () => {
    const [a, b] = [job("docx", "ok"), job("docx", "ok")];
    await Promise.all([fake()(a), fake()(b)]);
    expect(a.profileDir).not.toBe(b.profileDir);
    for (const p of [a, b]) expect(existsSync(join(p.profileDir, "user", "registrymodifications.xcu"))).toBe(true);
  });
});

describe("soffice 실행", () => {
  it("정상: 출력은 outDir의 입력 이름.pdf이고, HOME·TMPDIR은 작업 폴더이며 비밀 환경변수는 넘기지 않는다", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://secret");
    vi.stubEnv("ANTHROPIC_API_KEY", "secret-key");
    const paths = job("docx", "ok");
    await fake()(paths);
    expect(readFileSync(join(paths.outDir, "input.pdf"), "utf8")).toMatch(/^%PDF-/);
    const seen = JSON.parse(readFileSync(join(paths.outDir, "seen.json"), "utf8")) as { env: Record<string, string>; cwd: string };
    expect(seen.env.HOME).toBe(paths.homeDir);
    expect(seen.env.TMPDIR).toBe(paths.tmpDir);
    expect(seen.env).not.toHaveProperty("DATABASE_URL");
    expect(seen.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(seen.cwd).toBe(paths.homeDir);
  });

  it("soffice가 0이 아닌 코드로 끝나면 exit 오류와 stderr 끝부분을 담는다", async () => {
    await expect(fake()(job("docx", "fail"))).rejects.toMatchObject({ name: "ConvertError", reason: "exit", message: expect.stringContaining("boom") });
  });

  it("실행 파일이 없으면 spawn 오류", async () => {
    const converter = sofficeConverter({ timeoutMs: 5_000, bin: join(dir, "없는-soffice") });
    await expect(converter(job("docx", "ok"))).rejects.toMatchObject({ reason: "spawn" });
  });

  it("시간 제한을 넘기면 프로세스를 죽이고 timeout으로 끝난다 (행 걸린 soffice가 큐를 막지 못한다)", async () => {
    const paths = job("docx", "hang");
    const startedAt = Date.now();
    await expect(fake(2_000)(paths)).rejects.toSatisfy((error: unknown) => error instanceof ConvertError && error.reason === "timeout");
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    const pid = Number(readFileSync(join(paths.outDir, "pid"), "utf8"));
    for (let i = 0; i < 40 && isAlive(pid); i++) await sleep(50);
    expect(isAlive(pid), "시간 제한 뒤에도 프로세스가 살아 있다").toBe(false);
  });
});

// 진짜 LibreOffice(없으면 건너뜀). 첫 실행은 프로필을 만드느라 느리다.
const hasSoffice = spawnSync("soffice", ["--version"], { timeout: 30_000 }).status === 0;

async function minimalDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file("word/document.xml", '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>이차함수의 그래프 Hello</w:t></w:r></w:p></w:body></w:document>');
  return zip.generateAsync({ type: "nodebuffer" });
}

async function minimalXlsx(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("성적");
  sheet.addRow(["이름", "점수"]);
  sheet.addRow(["가학생", 95]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

describe.skipIf(!hasSoffice)("실제 LibreOffice 변환", () => {
  it.each([
    ["docx", minimalDocx],
    ["xlsx", minimalXlsx],
  ] as const)("%s를 pdf로 바꾼다", async (extension, build) => {
    const paths = job(extension, await build());
    await sofficeConverter({ timeoutMs: 100_000 })(paths);
    const output = readFileSync(join(paths.outDir, "input.pdf"));
    expect(output.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(output.length).toBeGreaterThan(500);
  }, 120_000);

  it("깨진 파일은 오류나 빈 출력으로 끝나고 시간 제한 안에 돌아온다", async () => {
    const paths = job("docx", "이건 docx가 아니다");
    const result = await sofficeConverter({ timeoutMs: 60_000 })(paths).then(
      () => "done",
      (error: unknown) => (error instanceof ConvertError ? error.reason : "other"),
    );
    expect(["done", "exit"]).toContain(result);
  }, 90_000);
});
