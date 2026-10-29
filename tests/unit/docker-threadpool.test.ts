import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0012: Argon2id는 libuv 스레드 풀을 쓰므로 app 컨테이너는 풀 크기를 기본 4보다 키워 둔다(학생·교사 게이트 합 8개 + 여유).
const root = join(import.meta.dirname, "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("UV_THREADPOOL_SIZE", () => {
  it("Dockerfile의 runner 단계에서 12로 설정한다", () => {
    const runner = read("Dockerfile").split(/^FROM .* AS runner$/m)[1];
    expect(runner).toBeDefined();
    expect(runner).toMatch(/UV_THREADPOOL_SIZE=12/);
  });

  it("docker-compose.yml의 app 서비스 environment에도 12로 설정한다", () => {
    const app = read("docker-compose.yml").split(/^ {2}app:$/m)[1]?.split(/^ {2}\w+:$/m)[0];
    expect(app).toMatch(/UV_THREADPOOL_SIZE: "12"/);
  });
});
