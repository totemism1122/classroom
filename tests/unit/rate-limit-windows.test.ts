import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEVICE_RULE, IP_RULE, TEACHER_TRUST_ISSUE_RULE, TRUSTED_BYPASS_RULE, TRUST_ISSUE_RULE, UNLOCK_RULE, type LimitRule } from "@/modules/auth/rate-limit";
import { GDOC_CHECK_RULE } from "@/modules/materials/gdoc-check";
import { UPLOAD_RULE } from "@/modules/sheets/attachments";
import { SELF_EXPORT_RULE } from "@/modules/sheets/student-export";

// 보존 정리는 창을 시작한 지 90일이 지나고 잠겨 있지 않은 login_attempts 행을 지운다(ADR 0023 4절).
// 그때 행이 있든 없든 bump의 결과가 같으려면 모든 규칙의 창과 잠금이 90일 이하여야 한다.
const RULES: Record<string, LimitRule> = {
  DEVICE_RULE, IP_RULE, TRUSTED_BYPASS_RULE, TRUST_ISSUE_RULE, TEACHER_TRUST_ISSUE_RULE, UNLOCK_RULE, GDOC_CHECK_RULE, UPLOAD_RULE, SELF_EXPORT_RULE,
};
const MAX_MS = 90 * 86_400_000;
const SRC = join(import.meta.dirname, "..", "..", "src");

describe("제한 규칙의 창과 잠금", () => {
  it.each(Object.entries(RULES))("%s는 90일 이하다", (_name, rule) => {
    expect(rule.windowMs).toBeLessThanOrEqual(MAX_MS);
    expect(rule.lockMs).toBeLessThanOrEqual(MAX_MS);
  });

  it("src의 모든 규칙이 위 목록에 있다(새 규칙은 더해야 한다)", () => {
    const declared: string[] = [];
    for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/.test(file) || file.startsWith("generated")) continue;
      for (const line of readFileSync(join(SRC, file), "utf8").split("\n")) {
        if (!/\bwindowMs\s*:/.test(line) || /^export type LimitRule\b/.test(line)) continue;
        // 규칙은 이름 붙인 상수 한 줄로만 만든다. 다른 모양이면 그 줄이 그대로 남아 아래 비교가 실패한다.
        declared.push(/\bconst (\w+_RULE): LimitRule = \{/.exec(line)?.[1] ?? `${file}: ${line.trim()}`);
      }
    }
    expect(declared.sort()).toEqual(Object.keys(RULES).sort());
  });
});
