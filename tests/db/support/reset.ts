import type { PrismaClient } from "@/generated/prisma/client";
import { db } from "@/lib/db";

// 테스트 파일은 임시 PostgreSQL 하나를 순서대로 나눠 쓴다. 앞 파일이 남긴 행에 기대지 않도록 각 파일은 시작할 때 resetDb()로 비운다.
// 비우는 대상은 public 스키마의 앱 표뿐이다. 마이그레이션 표(_prisma_migrations)와 pg-boss 스키마(pgboss.*)는 건드리지 않는다.
// 표 목록은 DB에서 읽으므로 3단계 이후 표가 늘어도 이 파일을 고칠 필요가 없다.
const KEEP = new Set(["_prisma_migrations"]);

type Layout = { tables: string[]; /** 자식(참조하는 쪽)이 부모보다 앞에 오는 순서 */ deleteOrder: string[] };
let layout: Promise<Layout> | undefined;

async function readLayout(client: PrismaClient): Promise<Layout> {
  const rows = await client.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
  const tables = rows.map((row) => row.tablename).filter((name) => !KEEP.has(name));
  const fks = await client.$queryRaw<{ child: string; parent: string }[]>`
    SELECT cl.relname AS child, pl.relname AS parent
    FROM pg_constraint c
    JOIN pg_class cl ON cl.oid = c.conrelid
    JOIN pg_class pl ON pl.oid = c.confrelid
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`;
  const childrenOf = new Map(tables.map((name) => [name, new Set<string>()]));
  for (const { child, parent } of fks) if (child !== parent) childrenOf.get(parent)?.add(child);
  const deleteOrder: string[] = [];
  const remaining = new Set(tables);
  while (remaining.size > 0) {
    const ready = [...remaining].filter((name) => [...childrenOf.get(name)!].every((child) => !remaining.has(child)));
    if (ready.length === 0) throw new Error(`외래 키가 순환합니다: ${[...remaining].join(", ")}`);
    for (const name of ready) {
      deleteOrder.push(name);
      remaining.delete(name);
    }
  }
  return { tables, deleteOrder };
}

const layoutOf = (client: PrismaClient) => (layout ??= readLayout(client));

/** 마이그레이션 표를 뺀 public 스키마의 앱 표 전부(DB에서 읽는다). 격리 헬퍼의 DB 스냅샷이 쓴다. */
export async function listAppTables(client: PrismaClient = db): Promise<string[]> {
  return (await layoutOf(client)).tables;
}

/**
 * 앱 표 전체를 TRUNCATE … CASCADE로 비운다. 파일 시작(beforeAll)에서 한 번 부른다.
 * 호출 한 번에 0.1초쯤 걸리므로(Windows 임시 PG 실측: 표 9개 약 130ms) 시험마다 부르지 않는다. 시험마다는 resetRows·resetRuntime을 쓴다.
 */
export async function resetDb(client: PrismaClient = db): Promise<void> {
  const { tables } = await layoutOf(client);
  await client.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((name) => `"${name}"`).join(", ")} CASCADE`);
}

/** 앱 표의 모든 행을 DELETE로 지운다(외래 키의 자식 표부터). 교사·강좌까지 시험마다 새로 만드는 파일의 beforeEach용. TRUNCATE보다 20배쯤 빠르다. */
export async function resetRows(client: PrismaClient = db): Promise<void> {
  const { deleteOrder } = await layoutOf(client);
  for (const name of deleteOrder) await client.$executeRawUnsafe(`DELETE FROM "${name}"`);
}

// 월드: 파일 시작에서 한 번 만들어 시험 사이에 남기는 표(교사·학년도·강좌·학생). resetRuntime은 이 표들을 뺀 나머지 전부를 지운다.
// 그래서 로그인 시도·감사·세션 같은 표는 물론 앞으로 생기는 열람 기록 등도 목록 없이 시험 사이에 비워진다.
// 반대로 월드처럼 파일 시작에 만들어 두고 시험 사이에 남겨야 하는 새 표(공유 템플릿 등)는 여기에 더해야 한다.
const WORLD_TABLES = new Set(["teachers", "school_years", "courses", "students"]);

/** 월드를 유지한 채 시험이 쌓은 행(월드 표를 뺀 나머지 전부)만 지운다. 월드를 유지하는 파일이 시험마다 호출한다. */
export async function resetRuntime(client: PrismaClient = db): Promise<void> {
  const { tables, deleteOrder } = await layoutOf(client);
  const missing = [...WORLD_TABLES].filter((name) => !tables.includes(name));
  if (missing.length > 0) throw new Error(`reset.ts의 WORLD_TABLES가 DB에 없는 표를 가리킵니다: ${missing.join(", ")}`);
  for (const name of deleteOrder.filter((n) => !WORLD_TABLES.has(n))) await client.$executeRawUnsafe(`DELETE FROM "${name}"`);
}
