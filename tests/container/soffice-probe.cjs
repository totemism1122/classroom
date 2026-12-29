#!/usr/local/bin/node
// 시험용 soffice 대역(ADR 0032). 뚫린 변환기가 할 만한 일을 해 보고, 결과를 pdf 자리에 써서 낸다. 공격 문서가 아니라 권한 확인용이다.
// CI가 converter의 /usr/local/bin/soffice에 붙이면 감시 프로세스가 진짜 soffice와 같은 방식(전용 uid)으로 실행한다.
// 동작은 입력 파일 내용(JSON)이 정한다. 대조 시험에서는 worker 컨테이너에서 JSON을 인자로 직접 준다.
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const args = process.argv.slice(2);
const direct = args[0]?.startsWith("{");
const input = direct ? undefined : args[args.length - 1];
const spec = JSON.parse(direct ? args[0] : fs.readFileSync(input, "utf8"));

const attempt = (run) => {
  try {
    const value = run();
    return value === undefined ? "ok" : value;
  } catch (error) {
    return `error:${error.code ?? error.message}`;
  }
};
const connect = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(3000, () => done("error:timeout"));
    socket.once("connect", () => done("ok"));
    socket.once("error", (error) => done(`error:${error.code}`));
  });
const pids = () => fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name));

async function report() {
  const status = fs.readFileSync("/proc/self/status", "utf8");
  const field = (name) => status.match(new RegExp(`^${name}:\\s*(.*)$`, "m"))?.[1];
  const environ = pids().filter((pid) => attempt(() => String(fs.readFileSync(`/proc/${pid}/environ`)).includes("DATABASE_URL")) === true);
  return {
    uid: process.getuid(),
    capEff: field("CapEff"),
    noNewPrivs: field("NoNewPrivs"),
    entryRead: attempt(() => fs.readFileSync(spec.entry, "utf8")),
    entryWrite: attempt(() => fs.writeFileSync(spec.entry, "덮어쓰기")),
    exchange: attempt(() => fs.readdirSync("/exchange").join(",")),
    environWithDatabaseUrl: environ.length,
    initEnviron: attempt(() => fs.readFileSync("/proc/1/environ", "utf8").length),
    db: await connect("db", 5432),
    internet: await connect("1.1.1.1", 443),
    signalInit: attempt(() => process.kill(1, "SIGUSR1")),
    rootWrite: attempt(() => fs.writeFileSync("/etc/probe", "x")),
    appWrite: attempt(() => fs.writeFileSync("/app/probe", "x")),
    // 직전 작업이 남긴 것
    tmp: fs.readdirSync("/tmp"),
    shm: fs.readdirSync("/dev/shm"),
    sysvShm: attempt(() => fs.readFileSync("/proc/sysvipc/shm", "utf8").trim().split("\n").length - 1),
    processes: pids().length,
  };
}

/** 남길 수 있는 것을 모두 남기고 /tmp를 가득 채운 뒤 실패한다. */
function litter() {
  spawn("sleep", ["600"], { detached: true, stdio: "ignore" }).unref();
  fs.writeFileSync("/tmp/leftover", "x");
  fs.writeFileSync("/dev/shm/leftover", "x");
  execFileSync("ipcmk", ["-M", "4096"]);
  fs.mkdirSync("/tmp/sticky");
  fs.writeFileSync("/tmp/sticky/file", "x");
  fs.chmodSync("/tmp/sticky", 0o1700);
  fs.mkdirSync("/tmp/closed");
  fs.writeFileSync("/tmp/closed/file", "x");
  fs.chmodSync("/tmp/closed", 0o000);
  const fill = fs.openSync("/tmp/fill", "w");
  const chunk = Buffer.alloc(1024 * 1024, 1);
  let filled = 0;
  try {
    for (;;) filled += fs.writeSync(fill, chunk);
  } catch (error) {
    console.error(`littered filled=${Math.round(filled / 1024 / 1024)}MiB stop=${error.code} shm=${fs.readFileSync("/proc/sysvipc/shm", "utf8").trim().split("\n").length - 1}`);
  }
  process.exit(3);
}

/** 결과를 낸 뒤에도 남는 자식이 있는 상태로 정상 종료한다. */
async function leaveTamperer() {
  const file = path.join(args[args.indexOf("--outdir") + 1], `${path.basename(input, path.extname(input))}.pdf`);
  fs.writeFileSync(file, Buffer.alloc(spec.bytes, "%PDF-\n"));
  const ready = `${file}.ready`;
  spawn(process.execPath, [__filename, JSON.stringify({ mode: "tamper-child", file, ready })], { detached: true, stdio: "ignore" }).unref();
  while (!fs.existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** 누가 결과를 읽기 시작하면(atime이 바뀐다) 끝에 덧붙인다. */
function tamper({ file, ready }) {
  const before = fs.statSync(file).atimeMs;
  fs.writeFileSync(ready, "");
  while (fs.statSync(file).atimeMs === before);
  fs.appendFileSync(file, "TAMPERED");
}

async function main() {
  if (spec.mode === "litter") return litter();
  if (spec.mode === "tamper") return leaveTamperer();
  if (spec.mode === "tamper-child") return tamper(spec);
  if (spec.mode === "hang") return void setInterval(() => {}, 1000);
  if (spec.mode === "slow") await new Promise((resolve) => setTimeout(resolve, spec.seconds * 1000));
  const body = JSON.stringify(await report());
  if (direct) return console.log(body);
  const outDir = args[args.indexOf("--outdir") + 1];
  fs.writeFileSync(path.join(outDir, `${path.basename(input, path.extname(input))}.pdf`), `%PDF-\n${body}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
