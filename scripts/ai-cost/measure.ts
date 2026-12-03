// AI 1회 단가 측정(이슈 153, ADR 0004). 요청 본문은 운영 경로가 만든 것과 같다(lib.ts).
//
// 사용법(저장소 루트에서; 키는 process.env.ANTHROPIC_API_KEY로만 읽고 어디에도 출력하지 않는다):
//   pnpm tsx scripts/ai-cost/measure.ts --offline                       네트워크 없음. 요청 본문 30개를 만들고 글자 수·최악 비용 상한만 출력
//   pnpm tsx --env-file=<.env 경로> scripts/ai-cost/measure.ts --count  messages.countTokens(무료)로 입력 토큰을 세고 출력 가정치(--assume-output, 기본 250)로 예상 비용 계산
//   pnpm tsx --env-file=<.env 경로> scripts/ai-cost/measure.ts --run --yes-i-approve-cost
//                                                                       실제 30회 호출(순차, 비용 발생). 두 플래그 중 하나라도 없으면 거부
//   pnpm tsx scripts/ai-cost/measure.ts --report [--file <결과.json>]   결과로 docs/ai-cost-measurement.md 생성(결과가 없으면 "측정 전" 뼈대)
// 결과는 scripts/ai-cost/results/*.json에 저장된다(.gitignore).
// ANTHROPIC_BASE_URL이 설정돼 있으면 가짜 서버로 측정될 수 있어 중단한다.
//   Claude Code 세션 안에서는 이 변수가 이미 설정돼 있으므로 `env -u ANTHROPIC_BASE_URL pnpm tsx ...`로 지우고 실행한다.
//   --env-file은 셸에 이미 있는 환경변수를 덮어쓰지 않는다(셸에 다른 ANTHROPIC_API_KEY가 있으면 그 키가 쓰인다).
// scripts 전용: 여기서 키를 읽는 것은 ai-server-only 정적 시험(src만 검사) 범위 밖의 예외다.
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AI_MODEL, AI_PRICES } from "@/modules/ai/constants";
import { createAnthropicClient } from "@/modules/ai/client";
import { EMPTY_USAGE, type AiUsage } from "@/modules/ai/pricing";
import {
  approxInputChars,
  assertRealEndpoint,
  buildAiRequest,
  callFromCount,
  callFromUsage,
  captureRequestBody,
  countParams,
  EXPECTED_PROMPT_COUNT,
  loadPrompts,
  parseCli,
  invalidRun,
  renderReport,
  summarize,
  worstCaseCostUsd,
  type CallResult,
  type MeasurementFile,
} from "./lib";

const here = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(here, "results");
const REPORT_PATH = join(here, "..", "..", "docs", "ai-cost-measurement.md");

const usd = (value: number) => `$${value.toFixed(6)}`;

function saveResults(measurement: MeasurementFile): string {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const file = join(RESULTS_DIR, `${measurement.createdAt.replaceAll(":", "-")}-${measurement.mode}.json`);
  writeFileSync(file, `${JSON.stringify(measurement, null, 2)}\n`);
  return file;
}

function newMeasurement(mode: "count" | "run", calls: CallResult[], assumedOutputTokens?: number): MeasurementFile {
  return { mode, createdAt: new Date().toISOString(), model: AI_MODEL, prices: AI_PRICES, ...(assumedOutputTokens ? { assumedOutputTokens } : {}), calls };
}

function makeSdk(): Anthropic {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY가 없습니다. --env-file=<경로>로 키가 든 .env를 넘기세요.");
  // 재시도는 비용이 한 번 더 청구될 수 있어 끈다.
  return new Anthropic({ apiKey, maxRetries: 0, timeout: 60_000 });
}

const problems = (message: string): never => {
  console.error(message);
  process.exit(1);
};

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  if (options.mode === "report") return report(options.resultFile);

  const file = loadPrompts(join(here, "prompts.json"));
  if (file.prompts.length !== EXPECTED_PROMPT_COUNT) problems(`프롬프트가 ${file.prompts.length}개입니다(${EXPECTED_PROMPT_COUNT}개여야 합니다).`);
  const bodies = await Promise.all(file.prompts.map((p) => captureRequestBody(p, file.teacherPrompt)));

  if (options.mode === "offline") {
    let worst = 0;
    file.prompts.forEach((p, i) => {
      const body = bodies[i];
      worst += worstCaseCostUsd(body);
      console.log(`${p.id} ${p.kind.padEnd(8)} model=${body.model} max_tokens=${body.max_tokens} system블록=${(body.system as unknown[]).length} 메시지=${body.messages.length} 글자≈${approxInputChars(body)}`);
    });
    console.log(`요청 본문 ${bodies.length}개 생성(네트워크 호출 없음). 30회 최악 비용 상한(입력 글자당 2토큰·출력 max_tokens 전부) ${usd(worst)}`);
    return;
  }

  assertRealEndpoint(process.env);
  const sdk = makeSdk();

  if (options.mode === "count") {
    const calls: CallResult[] = [];
    for (const [i, p] of file.prompts.entries()) {
      const { input_tokens } = await sdk.messages.countTokens(countParams(bodies[i]));
      const call = callFromCount(p, input_tokens, options.assumedOutputTokens);
      calls.push(call);
      console.log(`${p.id} ${p.kind.padEnd(8)} 입력 ${String(input_tokens).padStart(5)}토큰 예상 ${usd(call.costUsd)}`);
    }
    const path = saveResults(newMeasurement("count", calls, options.assumedOutputTokens));
    const s = summarize(calls);
    console.log(`예상 평균 ${usd(s.meanCostUsd)} / p90 ${usd(s.p90CostUsd)} (출력 ${options.assumedOutputTokens}토큰 가정). 저장: ${path}`);
    return;
  }

  // 실제 호출: 순차(운영처럼 같은 접두부가 이어서 요청된다). 첫 실패에서 멈추고 지금까지의 결과를 저장한다.
  // 운영 기본(teacherPrompt 빈 값)은 system 접두부가 캐시 최소 길이보다 짧아 캐시가 걸리지 않을 수 있다(캐시 토큰 0은 이상이 아니다).
  const client = createAnthropicClient(sdk);
  const calls: CallResult[] = [];
  let failure: string | null = null;
  for (const p of file.prompts) {
    let usage: AiUsage = EMPTY_USAGE;
    let answerChars = 0;
    let complete = false;
    let sawUsage = false;
    try {
      for await (const event of client.stream(buildAiRequest(p, file.teacherPrompt))) {
        if (event.type === "text") answerChars += event.text.length;
        else if (event.type === "usage") {
          usage = event.usage;
          sawUsage = true;
        } else complete = true;
      }
      if (!complete) throw new Error("스트림이 끝나기 전에 닫혔습니다.");
      const invalid = invalidRun(usage, sawUsage, answerChars);
      if (invalid) throw new Error(invalid);
    } catch (error) {
      failure = `${p.id}: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    const call = callFromUsage(p, usage, { answerChars });
    calls.push(call);
    console.log(`${p.id} ${p.kind.padEnd(8)} 입력 ${usage.inputTokens} 캐시쓰기 ${usage.cacheWriteTokens} 캐시읽기 ${usage.cacheReadTokens} 출력 ${usage.outputTokens} → ${usd(call.costUsd)}`);
  }
  const path = calls.length > 0 ? saveResults(newMeasurement("run", calls)) : null;
  const s = summarize(calls);
  console.log(`${calls.length}회 완료. 평균 ${usd(s.meanCostUsd)} / p90 ${usd(s.p90CostUsd)}${path ? `. 저장: ${path}` : ""}`);
  if (failure) problems(`호출 실패로 중단: ${failure}`);
}

function report(resultFile: string | null): void {
  let path = resultFile;
  if (path === null && existsSync(RESULTS_DIR)) {
    // 실측(run)을 우선하고, 없으면 count 중 가장 최근 것
    const names = readdirSync(RESULTS_DIR).filter((n) => n.endsWith(".json")).sort();
    const pick = names.filter((n) => n.endsWith("-run.json")).at(-1) ?? names.filter((n) => n.endsWith("-count.json")).at(-1);
    if (pick) path = join(RESULTS_DIR, pick);
  }
  const measurement = path ? (JSON.parse(readFileSync(path, "utf8")) as MeasurementFile) : null;
  writeFileSync(REPORT_PATH, renderReport(measurement));
  console.log(`${REPORT_PATH} 생성(${measurement ? `${measurement.mode} 결과 ${measurement.calls.length}건` : "측정 전 뼈대"}).`);
}

main().catch((error: unknown) => {
  // 오류 메시지만 출력한다(키·헤더는 싣지 않는다).
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
