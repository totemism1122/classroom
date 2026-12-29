import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// ARCHITECTURE.md 7절 "DB 포트 비노출": 외부에 열리는 포트는 caddy의 80·443뿐이다. db·app·worker는 compose 내부 네트워크로만 서로 만난다.
type Service = { ports?: unknown; expose?: unknown; network_mode?: string };
const compose = parse(readFileSync(join(import.meta.dirname, "..", "..", "docker-compose.yml"), "utf8")) as {
  services: Record<string, Service>;
};

describe("docker-compose.yml 포트 노출", () => {
  it("서비스는 caddy, app, worker, converter, db와 일회성 migrate다 (늘면 이 검사를 다시 본다)", () => {
    expect(Object.keys(compose.services).sort()).toEqual(["app", "caddy", "converter", "db", "migrate", "worker"]);
  });

  it.each(["db", "app", "worker", "converter", "migrate"])("%s는 호스트로 포트를 열지 않는다", (name) => {
    expect(compose.services[name].ports, `${name}.ports`).toBeUndefined();
  });

  it.each(["db", "app", "worker", "converter", "migrate"])("%s는 호스트 네트워크를 쓰지 않는다 (ports 없이도 호스트에 열리는 것을 막는다)", (name) => {
    expect([undefined, "none"], `${name}.network_mode`).toContain(compose.services[name].network_mode); // none은 네트워크가 아예 없다(converter)
  });

  it("외부 포트는 caddy의 80·443뿐이다", () => {
    const published = Object.entries(compose.services)
      .filter(([, service]) => service.ports !== undefined)
      .map(([name, service]) => [name, (service.ports as unknown[]).map(String).sort()]);
    expect(published).toEqual([["caddy", ["443:443", "80:80"]]]);
  });
});
