import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { assertPortsFree, isPortFree, pickFreePort } from "../e2e/support/ports";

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
  test("pickFreePort는 빈 포트를 돌려주고 exclude에 든 포트는 피한다", async () => {
    const first = await pickFreePort();
    expect(await isPortFree(first)).toBe(true);
    for (let i = 0; i < 20; i++) expect(await pickFreePort(new Set([first]))).not.toBe(first);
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
    const free = await pickFreePort();
    const started = Date.now();
    await expect(assertPortsFree({ db: free, app: busy })).rejects.toThrow(new RegExp(`app.*${busy}|${busy}.*app`));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("모두 비어 있으면 assertPortsFree가 통과한다", async () => {
    const a = await pickFreePort();
    const b = await pickFreePort(new Set([a]));
    await expect(assertPortsFree({ a, b })).resolves.toBeUndefined();
  });
});
