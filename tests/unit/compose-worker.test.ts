import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

// worker에는 외부 호출이 없으므로 외부로 나가는 길이 없는 internal 네트워크에만 붙이고(DB는 두 네트워크에 붙는다), 컨테이너 환경에는 필요한 값만 둔다.
// 문서를 여는 LibreOffice는 네트워크·파일 볼륨·비밀값이 없는 converter 컨테이너에 있다(ADR 0032). 실제 동작은 CI의 tests/container가 확인한다.
type Service = {
  networks?: string[] | Record<string, unknown>;
  network_mode?: string;
  env_file?: unknown;
  environment?: Record<string, unknown> | string[];
  mem_limit?: string;
  memswap_limit?: string;
  volumes?: string[];
  tmpfs?: string[];
  read_only?: boolean;
  cap_drop?: string[];
  cap_add?: string[];
  security_opt?: string[];
  pids_limit?: number;
  restart?: string;
};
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
    expect(keys.sort()).toEqual(["CONVERTER_DIR", "DATABASE_URL", "FILES_DIR", "TZ"]);
  });

  it("worker에는 메모리 상한이 있다", () => {
    expect(compose.services.worker.mem_limit).toMatch(/^\d+[mg]$/);
  });
});

describe("docker-compose.yml converter 격리 (ADR 0032)", () => {
  const converter = () => compose.services.converter;

  it("네트워크가 없고 env_file 없이 TZ만 받는다", () => {
    expect(converter().network_mode).toBe("none");
    expect(converter().networks).toBeUndefined();
    expect(converter().env_file).toBeUndefined();
    expect(converter().environment).toEqual({ TZ: "Asia/Seoul" });
  });

  it("볼륨은 worker와 주고받는 exchange 하나뿐이고 파일 볼륨이 없다", () => {
    expect(converter().volumes).toEqual(["exchange:/exchange"]);
    expect(compose.services.worker.volumes).toEqual(["files:/data/files", "exchange:/exchange"]);
    const users = Object.keys(compose.services).filter((name) => compose.services[name].volumes?.some((volume) => volume.startsWith("exchange:")));
    expect(users.sort()).toEqual(["converter", "worker"]);
  });

  it("루트는 읽기 전용, capability는 넷뿐이고 상승을 막는다", () => {
    expect(converter().read_only).toBe(true);
    expect(converter().tmpfs).toEqual(["/tmp:size=512m"]);
    expect(converter().cap_drop).toEqual(["ALL"]);
    expect(converter().cap_add).toEqual(["SETUID", "SETGID", "KILL", "DAC_OVERRIDE"]);
    expect(converter().security_opt).toEqual(["no-new-privileges:true"]);
    expect(converter().pids_limit).toBeGreaterThan(0);
  });

  it("작업마다 종료하므로 다시 띄우고, 메모리와 스왑에 상한이 있다", () => {
    expect(converter().restart).toBe("unless-stopped");
    expect(converter().mem_limit).toBe("1536m");
    expect(converter().memswap_limit).toBe("2g");
  });
});

// worker의 DB 계정은 superuser가 아니지만(ADR 0030) db 컨테이너에도 필요한 값만 둔다: .env 전체를 주면 DB에서 명령을 실행할 수 있게 된 경우에
// SESSION_SECRET·CODE_PEPPER·API 키까지 함께 읽힌다(ADR 0018 3절).
describe("docker-compose.yml db 환경", () => {
  it("db에는 .env 전체가 아니라 POSTGRES_USER·POSTGRES_PASSWORD·POSTGRES_DB만 주고, 값이 없으면 거부한다", () => {
    const { env_file, environment } = compose.services.db;
    expect(env_file).toBeUndefined();
    const env = environment as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(["POSTGRES_DB", "POSTGRES_PASSWORD", "POSTGRES_USER"]);
    for (const [key, value] of Object.entries(env)) expect(value, key).toMatch(new RegExp(`^\\$\\{${key}:\\?[^}]+\\}$`));
  });
});
