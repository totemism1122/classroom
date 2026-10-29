// 콘솔 프로그램(cmd.exe)을 windowsHide 없이 띄우는 가짜 서비스. embedded-postgres(initdb, postgres)와 Playwright 워커가 하는 일과 같다.
import { spawn } from "node:child_process";

const child = spawn("cmd.exe", ["/c", "ping -n 20 127.0.0.1 > NUL"], { stdio: "ignore" });
child.on("error", () => {});
console.log("READY");
setInterval(() => {}, 1000);
