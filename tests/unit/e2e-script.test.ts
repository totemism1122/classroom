import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "..", "..");

// 이슈 #17: 고정 포트가 점유돼 있으면 남의 서버를 재사용하거나 정지했다. 이제는 아무것도 빌드·기동하기 전에 명확한 오류로 실패한다.
test("지정한 포트가 점유돼 있으면 서버를 띄우기 전에 포트 이름과 번호를 담아 즉시 실패한다", async () => {
  const squatter = createServer();
  await new Promise<void>((resolve) => squatter.listen(0, resolve));
  const busy = (squatter.address() as { port: number }).port;
  try {
    const started = Date.now();
    const result = await new Promise<{ status: number | null; output: string }>((resolve) => {
      const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/e2e.ts"], {
        cwd: root,
        env: { ...process.env, E2E_APP_PORT: String(busy) },
        encoding: "utf8",
        timeout: 60_000,
      });
      resolve({ status: r.status, output: `${r.stdout}\n${r.stderr}` });
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(String(busy));
    expect(result.output).toMatch(/E2E_APP_PORT/);
    expect(result.output).toMatch(/이미 사용 중/);
    expect(Date.now() - started).toBeLessThan(30_000);
  } finally {
    squatter.close();
  }
}, 90_000);
