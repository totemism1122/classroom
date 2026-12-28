// tests/unit/e2e-harness.test.ts가 별도 프로세스로 띄우는 구동기. scripts/e2e.ts와 같은 Harness를 가짜 서비스로 움직인다.
import { join } from "node:path";
import { Harness, tcpConnectable } from "../../e2e/support/harness";
import { pickFreePort } from "../../e2e/support/ports";

const scenario = process.argv[2];
const fakeService = join(import.meta.dirname, "fake-service.mjs");

const harness = new Harness();
harness.installSignalHandlers();
try {
  const port = await pickFreePort();

  if (scenario === "crash") {
    const crashing = harness.spawn("crashing", process.execPath, ["-e", "console.log('boom-output'); process.exit(3)"]);
    await harness.waitReady("crashing", crashing, () => tcpConnectable(port), { timeoutMs: 15_000 });
  } else if (scenario === "never-ready") {
    const idle = harness.spawn("idle", process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    await harness.waitReady("idle", idle, () => tcpConnectable(port), { timeoutMs: 1500 });
  } else {
    const service = harness.spawn("fake", process.execPath, [fakeService, String(port)]);
    // READY 줄(손자 pid가 들어 있다)과 TCP 연결이 모두 돼야 준비된 것이다. TCP만 보면 READY보다 먼저 통과해 손자 pid를 못 읽을 수 있다.
    await harness.waitReady("fake", service, async () => /grandchild=\d+/.test(service.output()) && (await tcpConnectable(port)), { timeoutMs: 15_000 });
    const grandchild = Number(/grandchild=(\d+)/.exec(service.output())?.[1]);
    if (!Number.isInteger(grandchild)) throw new Error(`손자 pid를 읽지 못했습니다: ${service.output()}`);
    console.log(`INFO ${JSON.stringify({ driver: process.pid, service: service.child.pid, grandchild, port, runDir: harness.runDir })}`);
    if (scenario === "finish") {
      // 시험이 프로세스 생존을 확인하기 전에 정리하면 경합한다(#174). stdin에 신호가 오거나, 시험이 죽어 stdin이 닫힐 때까지 기다린다.
      await process.stdin[Symbol.asyncIterator]().next();
      await harness.shutdown();
      process.exit(0);
    }
    setInterval(() => {}, 1000); // hang: 시험이 이 프로세스를 직접 죽인다
  }
} catch (error) {
  console.error(`DRIVER_ERROR ${error instanceof Error ? error.message : String(error)}`);
  await harness.shutdown();
  process.exit(1);
}
