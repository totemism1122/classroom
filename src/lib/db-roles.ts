import type { PrismaClient } from "@/generated/prisma/client";

// app·worker의 DB 계정(ADR 0030). 권한을 주는 scripts/db-roles.ts와 시작 때 확인하는 worker가 이 목록 하나를 쓴다.
// app은 public의 모든 표(_prisma_migrations 제외)를 읽고 쓰고, worker는 아래에 적은 것만 갖는다. 빠뜨리면 거부되는 쪽이다.

export const APP_ROLE = "classroom_app";
export const WORKER_ROLE = "classroom_worker";

export const DML = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;

/** 두 계정이 DML을 갖는 pg-boss 표. `bam`(pg-boss가 SQL을 담아 두고 실행하는 표)은 어느 쪽에도 주지 않는다. */
export const PGBOSS_TABLES = ["version", "queue", "schedule", "subscription", "warning", "job_dependency", "instance", "job", "job_common", "queue_stats"];

export const CLEANUP_FUNCTION = "public.cleanup_orphan_attachments(timestamptz)";

export type TableGrant = {
  table: string;
  /** true면 표 전체, 배열이면 그 열만. */
  select?: true | string[];
  insert?: true;
  update?: string[];
  delete?: true;
};

export const WORKER_GRANTS: TableGrant[] = [
  { table: "file_blobs", select: true, update: ["status", "preview_key"], delete: true },
  { table: "material_files", select: ["blob_id"] },
  { table: "problem_images", select: ["problem_id", "blob_id", "field"] },
  { table: "problems", select: true, update: ["body_html", "answer_html", "solution_html", "render_version"] },
  { table: "materials", select: true, update: ["body_html", "render_version", "updated_at"] },
  { table: "entry_attachments", select: ["id", "storage_key"] },
  { table: "audit_log", select: ["id", "created_at"], insert: true, delete: true },
  { table: "notifications", select: ["id", "read_at", "created_at"], delete: true },
  // 끝난 로그인 정리(이슈 216). 토큰 해시·selector·validator·학생 id는 읽지 못한다.
  { table: "sessions", select: ["id", "expires_at", "revoked_at"], delete: true },
  { table: "remember_tokens", select: ["id", "expires_at", "revoked_at"], delete: true },
  { table: "ai_messages", select: ["id", "created_at", "thread_id"], delete: true },
  { table: "ai_threads", select: ["id", "created_at"], delete: true },
];

type Needed = { schema: string; name: string; privilege: string; column: string | null };

function neededByWorker(): Needed[] {
  const needed = WORKER_GRANTS.flatMap((grant) =>
    DML.flatMap((privilege) => {
      const value = grant[privilege.toLowerCase() as "select" | "insert" | "update" | "delete"];
      if (!value) return [];
      return (value === true ? [null] : value).map((column) => ({ schema: "public", name: grant.table, privilege, column }));
    }),
  );
  return needed.concat(PGBOSS_TABLES.flatMap((name) => DML.map((privilege) => ({ schema: "pgboss", name, privilege, column: null }))));
}

/** 지금 접속한 계정에 worker가 쓰는 권한 중 없는 것. 복원 뒤 db-roles를 빠뜨린 경우 등을 시작할 때 드러낸다. 카탈로그만 읽는다. */
export async function missingWorkerPrivileges(client: Pick<PrismaClient, "$queryRaw">): Promise<string[]> {
  const tables = await client.$queryRaw<{ missing: string }[]>`
    SELECT w.schema || '.' || w.name || coalesce('(' || w."column" || ')', '') || ' ' || w.privilege AS missing
    FROM jsonb_to_recordset(${JSON.stringify(neededByWorker())}::jsonb) AS w(schema text, name text, privilege text, "column" text)
    LEFT JOIN pg_namespace n ON n.nspname = w.schema
    LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = w.name
    WHERE NOT coalesce(
      has_schema_privilege(n.oid, 'USAGE') AND CASE
        WHEN w."column" IS NULL THEN has_table_privilege(c.oid, w.privilege)
        ELSE has_column_privilege(c.oid, w."column", w.privilege)
      END, false)`;
  const [fn] = await client.$queryRaw<{ ok: boolean }[]>`
    SELECT coalesce(has_function_privilege(to_regprocedure(${CLEANUP_FUNCTION})::oid, 'EXECUTE'), false) AS ok`;
  return [...tables.map((row) => row.missing), ...(fn.ok ? [] : [`${CLEANUP_FUNCTION} EXECUTE`])];
}
