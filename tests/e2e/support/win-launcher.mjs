// Windows 전용 런처. tests/e2e/support/harness.ts가 `detached`로 띄우고, 이 프로세스가 진짜 서비스를 숨은 콘솔과 함께 띄운다.
//
// 왜 필요한가: Windows에서 detached 프로세스는 콘솔이 없다. 그 아래에서 콘솔 프로그램(embedded-postgres의 initdb·postgres, Playwright 워커)을
// windowsHide 없이 띄우면 새 콘솔 창(Windows Terminal 포함)이 생기고, 사용자가 닫으면 아래 프로세스가 죽는다.
// 런처가 서비스를 detached 없이 windowsHide로 띄우면 서비스는 숨은 콘솔을 갖고 손자는 그 콘솔을 물려받는다.
// detached로 하는 이유(하네스의 job object 밖에 두어 정리를 항상 taskkill /T가 하게 함)는 그대로다.
//
// 사용: node win-launcher.mjs <command> [args...]. 표준 입출력은 그대로 물려주고 종료 코드를 전달한다.
import { spawn } from "node:child_process";

const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: "inherit", windowsHide: true });
child.on("error", (error) => {
  console.error(`win-launcher: ${command}을(를) 실행하지 못했습니다: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 1));
