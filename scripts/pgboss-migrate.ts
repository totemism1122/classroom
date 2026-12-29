// pg-boss 스키마를 만들고 올린다(ADR 0030). app·worker는 DML 권한만 있어 런타임에 스키마를 만들지 않는다(migrate: false).
// 소유자(DATABASE_URL)로 `pg-boss migrate` CLI를 돌린다. 이미 최신이면 아무것도 바꾸지 않는다. db:deploy·db:migrate·시험 DB가 함께 쓴다.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL이 설정되지 않았습니다.");

const cli = join(dirname(createRequire(import.meta.url).resolve("pg-boss")), "cli.js");
const result = spawnSync(process.execPath, [cli, "migrate"], { stdio: "inherit", env: { ...process.env, PGBOSS_DATABASE_URL: url } });
process.exit(result.status ?? 1);
