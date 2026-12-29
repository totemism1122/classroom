// app·worker의 DB 계정을 만들고 권한을 맞춘다(ADR 0030). `pnpm db:deploy`의 마지막 단계이며 소유자(DATABASE_URL)로 접속한다.
// 한 트랜잭션이고 여러 번 돌려도 같다: 두 계정의 권한·속성·소속을 모두 거둔 뒤 다시 준다. 중간에 실패하면 이전 그대로다.
// 비밀번호는 APP_DB_PASSWORD·WORKER_DB_PASSWORD에서 읽고 출력하지 않는다.
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "@/generated/prisma/client";
import { APP_ROLE, CLEANUP_FUNCTIONS, DML, PGBOSS_TABLES, WORKER_GRANTS, WORKER_ROLE, type TableGrant } from "@/lib/db-roles";

/** compose가 비밀번호를 DATABASE_URL에 그대로 끼워 넣으므로 URL에서 뜻이 있는 글자는 받지 않는다. */
function password(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name}가 비어 있습니다. .env에 넣으세요(openssl rand -hex 24).`);
  if (!/^[A-Za-z0-9._~-]+$/.test(value)) throw new Error(`${name}에는 영문·숫자와 . _ ~ - 만 쓸 수 있습니다(openssl rand -hex 24).`);
  return value;
}

const workerGrant = ({ table, select, insert, update, delete: remove }: TableGrant) => {
  const privileges = [
    select && (select === true ? "SELECT" : `SELECT (${select.join(", ")})`),
    insert && "INSERT",
    update && `UPDATE (${update.join(", ")})`,
    remove && "DELETE",
  ].filter(Boolean);
  return `GRANT ${privileges.join(", ")} ON public.${table} TO ${WORKER_ROLE}`;
};

async function apply(tx: Prisma.TransactionClient, logins: [string, string][]): Promise<void> {
  const run = (sql: string) => tx.$executeRawUnsafe(sql);
  const roles = logins.map(([role]) => role).join(", ");

  for (const [role, secret] of logins) {
    const [{ exists }] = await tx.$queryRaw<{ exists: boolean }[]>`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${role}) AS exists`;
    if (!exists) await run(`CREATE ROLE ${role}`);
    // 비밀번호는 파라미터로 넘겨 DB가 따옴표를 붙이게 한다(ALTER ROLE은 파라미터를 받지 않는다).
    const [{ sql }] = await tx.$queryRaw<{ sql: string }[]>`SELECT format('ALTER ROLE %I PASSWORD %L', ${role}::text, ${secret}::text) AS sql`;
    await run(sql);
    await run(`ALTER ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    const parents = await tx.$queryRaw<{ sql: string }[]>`
      SELECT format('REVOKE %I FROM %I', p.rolname, m.rolname) AS sql
      FROM pg_auth_members a JOIN pg_roles p ON p.oid = a.roleid JOIN pg_roles m ON m.oid = a.member WHERE m.rolname = ${role}`;
    for (const parent of parents) await run(parent.sql);
  }

  const [{ database }] = await tx.$queryRaw<{ database: string }[]>`SELECT quote_ident(current_database()) AS database`;
  await run(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC, ${roles}`);
  await run(`GRANT CONNECT ON DATABASE ${database} TO ${roles}`);
  // Prisma가 시각을 시간대 표시 없는 UTC로 저장하고 정리 함수가 now()와 비교한다(ADR 0030). 새 접속부터 적용된다.
  await run(`ALTER DATABASE ${database} SET timezone TO 'UTC'`);
  for (const schema of ["public", "pgboss"]) {
    await run(`REVOKE CREATE ON SCHEMA ${schema} FROM PUBLIC`);
    await run(`REVOKE ALL ON SCHEMA ${schema} FROM ${roles}`);
    await run(`GRANT USAGE ON SCHEMA ${schema} TO ${roles}`);
    // 표 권한을 거두면 열 권한도 함께 사라진다.
    for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) await run(`REVOKE ALL ON ALL ${kind} IN SCHEMA ${schema} FROM PUBLIC, ${roles}`);
  }
  await run(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM ${roles}`);

  // app: 지금의 표와 앞으로 생기는 표.
  await run(`GRANT ${DML.join(", ")} ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
  await run(`REVOKE ALL ON public._prisma_migrations FROM ${APP_ROLE}`);
  await run(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ${DML.join(", ")} ON TABLES TO ${APP_ROLE}`);

  for (const grant of WORKER_GRANTS) await run(workerGrant(grant));
  await run(`GRANT EXECUTE ON FUNCTION ${CLEANUP_FUNCTIONS.join(", ")} TO ${WORKER_ROLE}`);

  // pgboss에는 기본 권한을 걸지 않는다: pg-boss가 새로 만든 표는 목록에 더하기 전까지 거부된다.
  await run(`GRANT ${DML.join(", ")} ON ${PGBOSS_TABLES.map((table) => `pgboss.${table}`).join(", ")} TO ${roles}`);
  await run(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO ${roles}`);
  // pg-boss는 queue.table_name을 SQL 문장에 그대로 끼워 넣는다. 이 사이트의 큐는 모두 공용 표를 쓴다.
  await run(`ALTER TABLE pgboss.queue DROP CONSTRAINT IF EXISTS queue_shared_table_only`);
  await run(`ALTER TABLE pgboss.queue ADD CONSTRAINT queue_shared_table_only CHECK (table_name = 'job_common' AND partition = false)`);
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL이 설정되지 않았습니다.");
  const logins: [string, string][] = [
    [APP_ROLE, password("APP_DB_PASSWORD")],
    [WORKER_ROLE, password("WORKER_DB_PASSWORD")],
  ];
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  try {
    await db.$transaction((tx) => apply(tx, logins), { timeout: 60_000 });
    console.log(`DB 권한을 맞췄습니다: ${APP_ROLE}, ${WORKER_ROLE}`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error("[db-roles] 실패(권한은 바뀌지 않았습니다):", error instanceof Error ? error.message : error);
  process.exit(1);
});
