import { afterEach, expect, test, vi } from "vitest";
import { Harness } from "../e2e/support/harness";
import * as processTree from "../e2e/support/process-tree";

vi.mock("../e2e/support/process-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../e2e/support/process-tree")>()),
  killTreeSync: vi.fn(),
  terminateTree: vi.fn(async () => {}),
}));

const harnesses: Harness[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const harness of harnesses.splice(0)) harness.dispose();
});

// 이미 끝난 자식의 pid는 OS가 다른 프로세스에 다시 줄 수 있다. 그 pid로 트리를 죽이면 남의 프로세스를 죽인다.
// 실제 pid 재사용은 흉내 낼 수 없으므로, 정리 대상 선별(끝난 자식은 건너뜀)을 killTreeSync·terminateTree 호출로 확인한다.
test("dispose와 shutdown은 이미 끝난 자식을 정리 대상에서 뺀다", async () => {
  const harness = new Harness();
  harnesses.push(harness);
  const finished = harness.spawn("finished", process.execPath, ["-e", ""]);
  await finished.exited;
  const running = harness.spawn("running", process.execPath, ["-e", "setInterval(() => {}, 1000)"]);

  harness.dispose();
  expect(processTree.killTreeSync).toHaveBeenCalledTimes(1);
  expect(processTree.killTreeSync).toHaveBeenCalledWith(running.child.pid);
  expect(processTree.killTreeSync).not.toHaveBeenCalledWith(finished.child.pid);

  await harness.shutdown();
  const terminated = vi.mocked(processTree.terminateTree).mock.calls.map(([pid]) => pid);
  expect(terminated).toEqual([running.child.pid]);

  running.child.kill(); // killTreeSync는 가짜라 실제로 죽지 않았다
  await running.exited;
});
