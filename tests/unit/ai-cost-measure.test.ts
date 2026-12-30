import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AI_DEFAULT_MONTHLY_BUDGET_USD, AI_DEFAULT_STUDENT_DAILY_LIMIT, AI_MAX_OUTPUT_TOKENS, AI_MODEL, AI_PRICES } from "@/modules/ai/constants";
import { createAnthropicClient } from "@/modules/ai/client";
import { serverAiLimits } from "@/modules/ai/budget";
import { buildMessages, buildSystem } from "@/modules/ai/prompt";
import {
  assertRealEndpoint,
  callFromCount,
  callFromUsage,
  captureRequestBody,
  countParams,
  EXPECTED_PROMPT_COUNT,
  invalidRun,
  MONTHLY_BUDGET_USD,
  STUDENT_DAILY_LIMIT,
  loadPrompts,
  parseCli,
  percentile,
  renderReport,
  summarize,
  type MeasurementFile,
} from "../../scripts/ai-cost/lib";

// 이슈 153: 1회 단가 측정 도구. 네트워크를 부르는 시험은 없다.
const file = loadPrompts(join(import.meta.dirname, "..", "..", "scripts", "ai-cost", "prompts.json"));

describe("비용 계산", () => {
  it("운영 단가(pricing.ts)로 토큰별 비용을 더한다", () => {
    const call = callFromUsage({ id: "x", kind: "short" }, { inputTokens: 1000, outputTokens: 200, cacheWriteTokens: 400, cacheReadTokens: 5000 });
    const expected = (1000 * AI_PRICES.inputPerMTok + 200 * AI_PRICES.outputPerMTok + 400 * AI_PRICES.cacheWritePerMTok + 5000 * AI_PRICES.cacheReadPerMTok) / 1_000_000;
    expect(call.costUsd).toBeCloseTo(expected, 9);
  });

  it("--count 결과는 캐시 없이 입력 토큰 + 출력 가정치로 계산한다", () => {
    const call = callFromCount({ id: "x", kind: "short" }, 600, 250);
    expect(call).toMatchObject({ inputTokens: 600, outputTokens: 250, cacheWriteTokens: 0, cacheReadTokens: 0 });
    expect(call.costUsd).toBeCloseTo((600 * 0.1 + 250 * 0.5) / 1_000_000, 9);
  });

  it("백분위는 가까운 순위 방식이다", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([], 0.9)).toBe(0);
  });

  it("요약: 평균·중앙값·p90, 하루 30회 최대, 월 $90 감당 호출 수, ADR 가정 대비", () => {
    const calls = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, kind: "short" as const, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: (i + 1) * 0.0001 }));
    const s = summarize(calls);
    expect(s.meanCostUsd).toBeCloseTo(0.00055, 9);
    expect(s.medianCostUsd).toBeCloseTo(0.0005, 9);
    expect(s.p90CostUsd).toBeCloseTo(0.0009, 9);
    expect(s.studentDailyMaxUsd).toBeCloseTo(0.03, 9);
    expect(s.monthlyCallsAtMean).toBe(Math.floor(90 / 0.00055));
    expect(s.monthlyCallsAtP90).toBe(Math.floor(90 / s.p90CostUsd));
    expect(s.ratioToAdr).toBeCloseTo(0.00055 / 0.0006, 9);
  });

  it("측정 결과가 없으면 문서는 '측정 전'이고, 있으면 값이 채워진다", () => {
    expect(renderReport(null)).toContain("측정 전");
    const measurement: MeasurementFile = { mode: "run", createdAt: "2026-12-04T00:00:00.000Z", model: AI_MODEL, prices: AI_PRICES, calls: [callFromCount({ id: "a", kind: "short" }, 1000, 200)] };
    const text = renderReport(measurement);
    expect(text).not.toContain("측정 전");
    expect(text).toContain("$0.000200");
  });
});

describe("보고서 판정과 한도 상수", () => {
  const run = (calls: ReturnType<typeof callFromCount>[], mode: "run" | "count" = "run"): MeasurementFile => ({ mode, createdAt: "2026-12-04T00:00:00.000Z", model: AI_MODEL, prices: AI_PRICES, assumedOutputTokens: 250, calls });

  it("자동 판정 없이 배수만 보여 주고 사용자 판단으로 둔다(비싸든 싸든 같은 결론)", () => {
    for (const output of [10, 600]) {
      const text = renderReport(run([callFromCount({ id: "a", kind: "short" }, 1000, output)]));
      expect(text).toContain("사용자 판단 필요(이슈 #153)");
      expect(text).toContain("배");
      expect(text).not.toMatch(/그대로 둔다|한도 조정안을 사용자에게 묻는다/);
    }
  });

  it("count 결과 보고서는 예상치·판정 아님을 표시하고 run은 표시하지 않는다", () => {
    const calls = [callFromCount({ id: "a", kind: "short" }, 1000, 250)];
    expect(renderReport(run(calls, "count"))).toContain("예상치(출력 토큰 가정·캐시 미반영)입니다. 판정 아님.");
    expect(renderReport(run(calls, "run"))).not.toContain("판정 아님");
  });

  it("보고서에 캐시가 안 걸릴 수 있다는 설명이 있다", () => {
    expect(renderReport(null)).toContain("캐시 최소 길이보다 짧아 캐시가 걸리지 않을 수 있다");
  });

  it("lib의 한도 상수는 constants.ts의 값을 쓴다", () => {
    expect(STUDENT_DAILY_LIMIT).toBe(AI_DEFAULT_STUDENT_DAILY_LIMIT);
    expect(MONTHLY_BUDGET_USD).toBe(AI_DEFAULT_MONTHLY_BUDGET_USD);
    expect(serverAiLimits({}).studentDailyLimit).toBe(AI_DEFAULT_STUDENT_DAILY_LIMIT);
  });

  it("실제 호출 응답 검사: usage 없음·토큰 전부 0·답 없음은 실패, 정상은 통과", () => {
    const ok = { inputTokens: 500, outputTokens: 120, cacheWriteTokens: 0, cacheReadTokens: 0 };
    expect(invalidRun(ok, true, 300)).toBeNull();
    expect(invalidRun(ok, false, 300)).toMatch(/usage 이벤트/);
    expect(invalidRun({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0 }, true, 300)).toMatch(/모두 0/);
    expect(invalidRun(ok, true, 0)).toMatch(/답 글자/);
  });
});

describe("실행 가드", () => {
  it("모드는 정확히 하나여야 한다", () => {
    expect(() => parseCli([])).toThrow();
    expect(() => parseCli(["--offline", "--count"])).toThrow();
    expect(parseCli(["--offline"]).mode).toBe("offline");
    expect(parseCli(["--count"]).mode).toBe("count");
    expect(parseCli(["--report"]).mode).toBe("report");
  });

  it("--run만 주면 거부하고, 승인 플래그가 함께 있어야 한다", () => {
    expect(() => parseCli(["--run"])).toThrow(/yes-i-approve-cost/);
    expect(parseCli(["--run", "--yes-i-approve-cost"]).mode).toBe("run");
  });

  it("승인 플래그만 주거나 다른 모드에 붙이면 거부한다", () => {
    expect(() => parseCli(["--yes-i-approve-cost"])).toThrow();
    expect(() => parseCli(["--count", "--yes-i-approve-cost"])).toThrow();
  });

  it("출력 가정치는 1~max_tokens의 정수만 받는다", () => {
    expect(parseCli(["--count", "--assume-output", "300"]).assumedOutputTokens).toBe(300);
    expect(() => parseCli(["--count", "--assume-output", "0"])).toThrow();
    expect(() => parseCli(["--count", "--assume-output", String(AI_MAX_OUTPUT_TOKENS + 1)])).toThrow();
  });

  it("ANTHROPIC_BASE_URL이 있으면 중단하고 값은 메시지에 싣지 않는다", () => {
    expect(() => assertRealEndpoint({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" })).toThrow(/ANTHROPIC_BASE_URL/);
    expect(() => assertRealEndpoint({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" })).not.toThrow(/9999/);
    expect(() => assertRealEndpoint({})).not.toThrow();
  });
});

describe("프롬프트 파일", () => {
  const prompts = file.prompts;

  it("30개이고 id가 겹치지 않으며 다섯 종류가 모두 있다", () => {
    expect(prompts).toHaveLength(EXPECTED_PROMPT_COUNT);
    expect(new Set(prompts.map((p) => p.id)).size).toBe(EXPECTED_PROMPT_COUNT);
    expect(new Set(prompts.map((p) => p.kind))).toEqual(new Set(["short", "math", "review", "long", "followup"]));
  });

  it("모든 항목에 문항·질문·출처가 있고 이어지는 대화는 user로 시작해 번갈아 간다", () => {
    for (const p of prompts) {
      expect(p.problemMd?.trim(), p.id).toBeTruthy();
      expect(p.question.trim(), p.id).toBeTruthy();
      expect(p.source, p.id).toMatch(/^scripts\/seed-content\.ts /);
      p.history.forEach((m, i) => expect(m.role, `${p.id}[${i}]`).toBe(i % 2 === 0 ? "user" : "assistant"));
      if (p.history.length > 0) expect(p.history.at(-1)?.role, p.id).toBe("assistant");
      expect(p.kind === "followup", p.id).toBe(p.history.length > 0);
    }
    expect(prompts.some((p) => p.work)).toBe(true);
    expect(prompts.some((p) => /\$[^$]+\$/.test(p.question))).toBe(true);
  });

  it("학생 이름·번호·학번·개별코드·연락처 형태가 없다", () => {
    const patterns: [string, RegExp][] = [
      ["이름+번호", /[가-힣]{2,4}\s*\(?\d{1,2}\s*번\)?/],
      ["학번", /학번|\d학년\s*\d{1,2}반/],
      ["5자리 이상 숫자", /\d{5,}/],
      ["개별코드(8자)", /\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[2-9A-HJKMN-Z]{8}\b/],
      ["이메일·전화", /@|\d{2,3}-\d{3,4}-\d{4}/],
    ];
    const text = JSON.stringify(prompts.map((p) => [p.problemMd, p.work, p.question, p.history])).replace(/blob:[0-9a-f-]{36}/g, "blob:");
    for (const [name, pattern] of patterns) expect(text, name).not.toMatch(pattern);
  });
});

describe("요청 본문은 운영 경로와 같다", () => {
  it("30개 모두 운영 빌더(buildSystem·buildMessages)와 클라이언트(createAnthropicClient)가 만든 본문이다", async () => {
    for (const p of file.prompts) {
      const body = await captureRequestBody(p, file.teacherPrompt);
      expect(body.model, p.id).toBe(AI_MODEL);
      expect(body.max_tokens, p.id).toBe(AI_MAX_OUTPUT_TOKENS);
      expect(body.stream, p.id).toBe(true);
      expect(body.thinking, p.id).toEqual({ type: "disabled" });
      expect(body.system, p.id).toEqual(buildSystem(file.teacherPrompt));
      expect(body.messages, p.id).toEqual(buildMessages(p.history, { problemMd: p.problemMd, work: p.work, question: p.question }));
      expect((body.system as { cache_control?: unknown }[]).at(-1)?.cache_control, p.id).toEqual({ type: "ephemeral" });
    }
  });

  it("측정 도구가 따로 만든 것이 아니라 클라이언트가 SDK에 넘기는 인자를 그대로 가로챈다", async () => {
    const p = file.prompts[0];
    let seen: unknown;
    const sdk = { messages: { create: async (body: unknown) => ((seen = body), (async function* () {})()) } } as unknown as Anthropic;
    for await (const event of createAnthropicClient(sdk).stream({ system: buildSystem(file.teacherPrompt), messages: buildMessages(p.history, { problemMd: p.problemMd, work: p.work, question: p.question }), maxTokens: AI_MAX_OUTPUT_TOKENS })) void event;
    expect(await captureRequestBody(p, file.teacherPrompt)).toEqual(seen);
  });

  it("countTokens에는 모델·system·messages만 넘긴다", async () => {
    const params = countParams(await captureRequestBody(file.prompts[0], file.teacherPrompt));
    expect(Object.keys(params).sort()).toEqual(["messages", "model", "system"]);
  });
});
