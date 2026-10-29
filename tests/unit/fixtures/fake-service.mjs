// 하네스 시험용 가짜 서비스: 포트를 열고, 손자 프로세스를 하나 만든다(프로세스 트리 종료를 확인하려고).
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const port = Number(process.argv[2]);
// Windows에서는 detached 손자가 하네스의 job object 밖에 놓여, postgres의 --forkaux 같은 손자와 같은 처지가 된다.
// 이 경우에도 정리 코드(taskkill /T)가 손자를 끝내는지를 본다. POSIX에서는 detached면 그룹을 벗어나므로 같은 그룹에 둔다(postgres와 같다).
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform === "win32" });
createServer((_req, res) => res.end("ok")).listen(port, "127.0.0.1", () => {
  console.log(`READY grandchild=${grandchild.pid}`);
});
