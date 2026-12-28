import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// ADR 0018 3절 "한계 없음": worker(LibreOffice)는 문서 안 외부 링크를 가져오지 못해야 한다. worker에는 외부 호출이 없으므로
// 외부로 나가는 길이 없는 internal 네트워크에만 붙이고(DB는 두 네트워크에 붙는다), 컨테이너 환경에는 필요한 값만 둔다.
type Service = { networks?: string[] | Record<string, unknown>; network_mode?: string; env_file?: unknown; environment?: Record<string, unknown> | string[]; mem_limit?: string };
const compose = parse(readFileSync(join(import.meta.dirname, "..", "..", "docker-compose.yml"), "utf8")) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
};
const networksOf = (name: string) => {
  const { networks } = compose.services[name];
  return networks === undefined ? ["default"] : Array.isArray(networks) ? networks : Object.keys(networks);
};

describe("docker-compose.yml worker 격리", () => {
  it("worker는 internal 네트워크에만 연결된다 (외부로 나가는 길이 없다)", () => {
    expect(networksOf("worker")).toEqual(["worker_net"]);
    expect(compose.networks.worker_net?.internal).toBe(true);
    expect(compose.services.worker.network_mode).toBeUndefined();
  });

  it("worker_net에는 worker와 db뿐이다 (db는 기본 네트워크에도 남아 app이 닿는다)", () => {
    const members = Object.keys(compose.services).filter((name) => networksOf(name).includes("worker_net"));
    expect(members.sort()).toEqual(["db", "worker"]);
    expect(networksOf("db").sort()).toEqual(["default", "worker_net"]);
  });

  it("기본 네트워크는 internal이 아니다 (caddy·app의 외부 통신을 막지 않는다)", () => {
    expect(compose.networks.default?.internal).toBeFalsy();
    for (const name of ["caddy", "app"]) expect(networksOf(name), name).toEqual(["default"]);
  });

  it("worker 환경은 필요한 값뿐이다 (.env 전체를 주지 않는다: /proc/<pid>/environ으로 비밀이 읽히지 않게)", () => {
    const { env_file, environment } = compose.services.worker;
    expect(env_file).toBeUndefined();
    const keys = Array.isArray(environment) ? environment.map((entry) => String(entry).split("=")[0]) : Object.keys(environment ?? {});
    expect(keys.sort()).toEqual(["DATABASE_URL", "FILES_DIR", "TZ"]);
  });

  it("worker에는 메모리 상한이 있다 (soffice 한 건이 수백 MB를 쓴다)", () => {
    expect(compose.services.worker.mem_limit).toMatch(/^\d+[mg]$/);
  });
});

// worker의 DB 계정은 superuser라 `COPY ... FROM PROGRAM`으로 db 컨테이너의 환경을 읽을 수 있다. db에 .env 전체를 주면
// SESSION_SECRET·CODE_PEPPER·API 키가 그 길로 읽혀 위의 worker 격리가 우회된다(ADR 0018 3절).
describe("docker-compose.yml db 환경", () => {
  it("db에는 .env 전체가 아니라 POSTGRES_USER·POSTGRES_PASSWORD·POSTGRES_DB만 주고, 값이 없으면 거부한다", () => {
    const { env_file, environment } = compose.services.db;
    expect(env_file).toBeUndefined();
    const env = environment as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(["POSTGRES_DB", "POSTGRES_PASSWORD", "POSTGRES_USER"]);
    for (const [key, value] of Object.entries(env)) expect(value, key).toMatch(new RegExp(`^\\$\\{${key}:\\?[^}]+\\}$`));
  });
});
