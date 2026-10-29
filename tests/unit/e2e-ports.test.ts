import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { assertPortsFree, isPortFree, pickFreePorts } from "../e2e/support/ports";

const open: Server[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

function occupy(host?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    open.push(server);
    server.once("error", reject);
    server.listen(0, host, () => resolve((server.address() as { port: number }).port));
  });
}

describe("E2E 포트 선택", () => {
  test("pickFreePorts는 서로 다른 빈 포트를 요청한 개수만큼 돌려준다", async () => {
    const ports = await pickFreePorts(3);
    expect(new Set(ports).size).toBe(3);
    for (const port of ports) expect(await isPortFree(port)).toBe(true);
  });

  test("누가 점유한 포트(IPv4)는 free가 아니다", async () => {
    const port = await occupy("127.0.0.1");
    expect(await isPortFree(port)).toBe(false);
  });

  test("누가 점유한 포트(모든 주소)는 free가 아니다", async () => {
    const port = await occupy();
    expect(await isPortFree(port)).toBe(false);
  });

  test("assertPortsFree는 점유된 포트의 이름과 번호를 담아 즉시 실패한다", async () => {
    const busy = await occupy();
    const [free] = await pickFreePorts(1);
    const started = Date.now();
    await expect(assertPortsFree({ db: free, app: busy })).rejects.toThrow(new RegExp(`app.*${busy}|${busy}.*app`));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("모두 비어 있으면 assertPortsFree가 통과한다", async () => {
    const [a, b] = await pickFreePorts(2);
    await expect(assertPortsFree({ a, b })).resolves.toBeUndefined();
  });
});
