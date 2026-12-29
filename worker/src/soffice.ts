import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// LibreOffice headless 실행(ADR 0018 3절). 업로드는 교사 전용이지만 파일 내용은 신뢰하지 않는다:
//  - 시간 제한: 넘으면 프로세스 그룹째 SIGKILL하고 실패로 끝낸다(행 걸린 soffice가 큐를 막지 못한다).
//  - 프로필 격리: 작업마다 새 UserInstallation 폴더를 쓴다. 동시 실행이 서로의 프로필·잠금 파일을 건드리지 않고, 작업이 끝나면 프로필째 지워진다.
//  - 매크로·외부 링크 금지: 그 프로필의 레지스트리에 매크로 보안 수준 최상·매크로 실행 끔과, 문서 안 링크(외부 이미지·file:// 포함) 갱신 안 함을 미리 써 둔다.
//    네트워크는 compose가 converter를 `network_mode: none`으로 띄워 막고, 이 설정은 file:// 같은 로컬 링크를 막는다(둘 다 필요하다).
//  - 입력·출력 이름은 호출자가 정한 고정 경로뿐이다(원본 이름·교사 입력은 soffice에 닿지 않는다).
//  - 환경변수는 허용 목록만 넘긴다.
//  - 운영에서는 별도 converter 컨테이너(파일 볼륨·네트워크·비밀값 없음)가 전용 uid로 이 코드를 돌린다(ADR 0032, converter-server.ts). 맥 개발과 단위 시험은 worker가 직접 돌린다.
// converter 이미지는 `node`가 타입만 지워 실행하므로 node 내장 모듈만 가져오고, enum·매개변수 속성을 쓰지 않는다.

export type SofficePaths = {
  /** 변환할 파일(작업 폴더 안, 고정 이름) */
  inputPath: string;
  /** soffice가 pdf를 쓰는 폴더. 출력 이름은 입력 파일 이름의 확장자만 pdf로 바뀐 것이다. */
  outDir: string;
  /** 이 작업 전용 LibreOffice 프로필 폴더 */
  profileDir: string;
  /** HOME·TMPDIR로 쓰는 작업 전용 폴더 */
  homeDir: string;
  tmpDir: string;
};

export type Converter = (paths: SofficePaths, signal?: AbortSignal) => Promise<void>;

export class ConvertError extends Error {
  /** output은 결과 파일 이상, interrupted는 변환 중 converter가 죽은 것이다. */
  readonly reason: "timeout" | "exit" | "spawn" | "output" | "interrupted";

  constructor(reason: ConvertError["reason"], message: string) {
    super(message);
    this.name = "ConvertError";
    this.reason = reason;
  }
}

const REGISTRY_NS = 'xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';

const SCRIPTING = "/org.openoffice.Office.Common/Security/Scripting";
const item = (path: string, name: string, value: string | number | boolean) =>
  `<item oor:path="${path}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`;

/**
 * 프로필의 user/registrymodifications.xcu로 들어가는 잠금 설정.
 *  - 매크로: 보안 수준 3(최상: 서명된 신뢰 위치의 매크로만), 매크로 실행 끔, 신뢰 못 할 참조 문서의 링크 차단, 능동 콘텐츠 끔(버전에 키가 없으면 무시된다).
 *  - 링크 갱신: Writer(Link 2 = 안 함)와 Calc(Link 1 = 안 함)는 값의 의미가 반대다. 외부 이미지·file:// 링크를 문서를 열 때 가져오지 않게 한다.
 */
export const PROFILE_LOCKDOWN_XCU = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items ${REGISTRY_NS}>
${[
  item(SCRIPTING, "MacroSecurityLevel", 3),
  item(SCRIPTING, "DisableMacrosExecution", true),
  item(SCRIPTING, "BlockUntrustedRefererLinks", true),
  item(SCRIPTING, "DisableActiveContent", true),
  item("/org.openoffice.Office.Writer/Content/Update", "Link", 2),
  item("/org.openoffice.Office.Calc/Content/Update", "Link", 1),
].join("\n")}
</oor:items>
`;

export function sofficeArgs({ inputPath, outDir, profileDir }: Pick<SofficePaths, "inputPath" | "outDir" | "profileDir">): string[] {
  return [
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    "--headless",
    "--invisible",
    "--norestore",
    "--nologo",
    "--nodefault",
    "--nolockcheck",
    "--convert-to",
    "pdf",
    "--outdir",
    outDir,
    inputPath,
  ];
}

const ENV_ALLOWLIST = ["PATH", "SystemRoot", "TZ"];

export function sofficeEnv({ homeDir, tmpDir }: Pick<SofficePaths, "homeDir" | "tmpDir">): Record<string, string> {
  const env: Record<string, string> = { HOME: homeDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir, LANG: "C.UTF-8" };
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// 자식이 새 프로세스 그룹의 리더이므로(detached) 그룹 전체(soffice 래퍼가 띄운 soffice.bin 포함)를 한 번에 죽인다.
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

const STDERR_TAIL = 400;

export type RunOptions = {
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  /** 지정하면 그 uid·gid로 내려 실행한다(root인 converter의 감시 프로세스, ADR 0032). */
  runAs?: { uid: number; gid: number };
  /** abort되면 프로세스 그룹째 죽인다. */
  signal?: AbortSignal;
};

/** 시간 제한이 있는 프로세스 실행. 종료 코드를 돌려주고, 제한을 넘기면 죽인 뒤 timeout으로 거절한다. */
export function runWithTimeout(bin: string, args: string[], options: RunOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      ...options.runAs,
      cwd: options.cwd,
      env: options.env as NodeJS.ProcessEnv, // 허용 목록만 담은 환경(NODE_ENV 등은 일부러 넘기지 않는다)
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL);
    });
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stderr.destroy();
      finish();
    };
    const stop = (error: ConvertError) => {
      killTree(child);
      settle(() => reject(error));
    };
    const onAbort = () => stop(new ConvertError("exit", "변환을 중단했습니다."));
    const timer = setTimeout(() => stop(new ConvertError("timeout", `변환이 ${options.timeoutMs}ms를 넘어 중단했습니다.`)), options.timeoutMs);
    child.once("error", (error) => settle(() => reject(new ConvertError("spawn", `실행하지 못했습니다: ${error.message}`))));
    child.once("close", (code, signal) =>
      settle(() => (code === 0 ? resolve() : reject(new ConvertError("exit", `종료 코드 ${code ?? signal}. ${stderr.trim()}`)))),
    );
    options.signal?.addEventListener("abort", onAbort);
    if (options.signal?.aborted) onAbort();
  });
}

export type SofficeOptions = {
  timeoutMs: number;
  /** 실행 파일. 기본은 PATH의 soffice. */
  bin?: string;
  /** bin 뒤, soffice 인자 앞에 붙는 인자(시험이 node 스크립트를 가짜 soffice로 쓸 때). */
  prefixArgs?: string[];
  runAs?: RunOptions["runAs"];
};

/** soffice로 docx·xlsx를 pdf로 바꾸는 Converter. 결과는 `<outDir>/<입력 이름 확장자만 pdf>`다. */
export function sofficeConverter({ timeoutMs, bin = "soffice", prefixArgs = [], runAs }: SofficeOptions): Converter {
  return async (paths, signal) => {
    await mkdir(join(paths.profileDir, "user"), { recursive: true });
    await Promise.all([mkdir(paths.outDir, { recursive: true }), mkdir(paths.homeDir, { recursive: true }), mkdir(paths.tmpDir, { recursive: true })]);
    await writeFile(join(paths.profileDir, "user", "registrymodifications.xcu"), PROFILE_LOCKDOWN_XCU);
    await runWithTimeout(bin, [...prefixArgs, ...sofficeArgs(paths)], { env: sofficeEnv(paths), cwd: paths.homeDir, timeoutMs, runAs, signal });
  };
}
