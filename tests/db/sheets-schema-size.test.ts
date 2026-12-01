import { afterAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { jsonbTextBytes } from "@/modules/sheets/schema";

// jsonbTextBytes가 DB의 `octet_length(schema_json::text)`(sheet_templates_schema_size CHECK)와 같은지 대조한다.
afterAll(async () => {
  await db.$disconnect();
});

async function pgBytes(value: unknown): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ n: number }[]>("select octet_length($1::jsonb::text)::int as n", JSON.stringify(value));
  return rows[0].n;
}

const CASES: Record<string, unknown> = {
  "키 순서와 중첩": { bbb: 1, a: [1, 2, { z: "x", y: null }], c: true, d: {}, e: [] },
  한글과_이모지: { label: "나의 풀이 – “따옴표” 😀 \\ /", k: "가".repeat(10) },
  제어문자: { s: "a\nb\tc\u0001\u001f\u007f " },
  소수: { n: 0.1, m: 0.30000000000000004, k: -0, z: 123456789.123 },
  큰_지수: { n: 1e21, m: 1.5e22, big: 1e300 },
  작은_지수: { n: 1e-7, m: -5e-324, k: 1.25e-10 },
  정수: { a: 0, b: -1, c: 2147483647, d: 1e15 },
};

describe("jsonbTextBytes 대 PostgreSQL jsonb 텍스트", () => {
  for (const [name, value] of Object.entries(CASES)) {
    it(name, async () => {
      expect(jsonbTextBytes(value)).toBe(await pgBytes(value));
    });
  }
});
