// 하네스 시험용 가짜 서비스: 포트를 열고, 손자 프로세스를 하나 만든다(프로세스 트리 종료를 확인하려고).
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const port = Number(process.argv[2]);
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
createServer((_req, res) => res.end("ok")).listen(port, "127.0.0.1", () => {
  console.log(`READY grandchild=${grandchild.pid}`);
});
