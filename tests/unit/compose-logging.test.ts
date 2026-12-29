import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// 컨테이너 로그는 회전 설정이 없으면 끝없이 쌓인다(이슈 204). 80GB 디스크에서 서비스당 200MB(합계 1GB 미만)로 묶는다:
// 오류·경고만 적히는 로그라 며칠 전 장애를 찾기에 넉넉하다. 새 서비스도 같은 설정을 써야 한다.
const compose = parse(readFileSync(join(import.meta.dirname, "..", "..", "docker-compose.yml"), "utf8"), { merge: true }) as {
  services: Record<string, { logging?: unknown }>;
};

describe("docker-compose.yml 로그 회전", () => {
  it("모든 서비스가 같은 크기 제한(json-file, 20MB 10개)을 둔다", () => {
    const expected = { driver: "json-file", options: { "max-size": "20m", "max-file": "10" } };
    expect(Object.fromEntries(Object.entries(compose.services).map(([name, service]) => [name, service.logging]))).toEqual(
      Object.fromEntries(Object.keys(compose.services).map((name) => [name, expected])),
    );
  });
});
