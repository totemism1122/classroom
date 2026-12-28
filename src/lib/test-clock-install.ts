import { db } from "@/lib/db";
import { createClockReader } from "@/lib/test-clock-file";
import { checkBindHost, checkClockFile, checkDatabaseUrl, checkRuntime, checkTestDatabase, type Verdict } from "@/lib/test-clock-guard";
import { installServerClock } from "@/lib/time";

// E2E 시험용 서버 시계 설치(ADR 0025). src/instrumentation.ts의 nodejs 분기가 동적으로 불러 온다. 환경변수가 없으면 호출되지 않는다.
// 가드가 하나라도 실패하면 이유를 남기고 프로세스를 끝낸다(예외만 던지면 서버가 계속 뜰 수 있다).

const TEST_CLOCK_WARNING = "[TEST CLOCK ENABLED]";

export async function installTestClock(env: Record<string, string | undefined>, exit: (code: number) => never = process.exit): Promise<void> {
  const file = env.E2E_CLOCK_FILE;
  const checks: [string, () => Verdict | Promise<Verdict>][] = [
    ["실행 환경", () => checkRuntime(env)],
    ["DATABASE_URL", () => checkDatabaseUrl(env.DATABASE_URL)],
    ["HOSTNAME", () => checkBindHost(env.HOSTNAME)],
    ["시계 파일", () => (file ? checkClockFile(file) : { ok: false, reason: "경로가 없다" })],
    ["시험 DB 증명", () => checkTestDatabase((sql) => db.$queryRawUnsafe<Record<string, unknown>[]>(sql), env.E2E_CLOCK_DB_TOKEN)],
  ];
  for (const [name, check] of checks) {
    const verdict = await check();
    if (!verdict.ok) {
      console.error(`${TEST_CLOCK_WARNING} 가드 실패, 기동을 거부한다: ${name}: ${verdict.reason}`);
      exit(1);
      throw new Error(`${TEST_CLOCK_WARNING} 가드 실패: ${name}`); // exit가 돌아와도(주입·모의) 다음 가드나 설치로 넘어가지 않는다
    }
  }
  installServerClock(createClockReader(file!));
  console.warn(`${TEST_CLOCK_WARNING} 서버 시계가 시험용 파일(${file})을 따른다. 운영에서는 나오면 안 되는 줄이다.`);
}
