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
    await harness.waitReady("fake", service, () => tcpConnectable(port), { timeoutMs: 15_000 });
    const grandchild = Number(/grandchild=(\d+)/.exec(service.output())?.[1]);
    console.log(`INFO ${JSON.stringify({ driver: process.pid, service: service.child.pid, grandchild, port, runDir: harness.runDir })}`);
    if (scenario === "finish") {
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
