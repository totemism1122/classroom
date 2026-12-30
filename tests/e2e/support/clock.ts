import { renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { test as baseTest, TestInfo } from "@playwright/test";
import { createClockReader } from "@/lib/test-clock-file";
import { createFileLock, exclusiveWith, lockId, type FileLock } from "./file-lock";

// 시험용 서버 시계 도구(ADR 0025). 시계 프로젝트(ipad-clock·chromebook-clock)는 프로젝트마다 자기 시계 앱과 시계 파일을 하나씩 갖는다(scripts/e2e.ts가 띄운다).
// 같은 프로젝트의 spec 파일들이 한 시계를 나눠 쓰므로(워커가 둘이다) 시험은 프로젝트별 잠금 안에서 돈다(exclusiveClock). 기본 앱(ipad·chromebook)은 시계가 꺼져 있다.

const clockDir = (project: string) => {
  const base = process.env.E2E_CLOCK_DIR;
  if (!base) throw new Error("E2E_CLOCK_DIR가 없습니다. 시계 프로젝트는 pnpm e2e(scripts/e2e.ts)로 실행하세요.");
  return join(base, project);
};

/** 이 시험이 속한 프로젝트의 시계 파일. */
export const clockFile = (info: TestInfo) => join(clockDir(info.project.name), "clock.json");

export type ClockInput = { at: string; running?: boolean };

/**
 * 시계는 잠금(exclusiveClock)을 쥔 시험만 옮긴다(이슈 282). Playwright는 beforeEach 하나(잠금 대기)가 실패해도 뒤의 beforeEach를
 * 계속 돌린다. 쥐지 않은 시험이 시계를 옮기면 잠금을 쥔 시험의 세션이 만료로 판정돼 401이 난다.
 */
function assertHoldsClock(info: TestInfo): void {
  if (!lockFor(info).owns(lockId(info))) throw new Error(`시험 시계(${info.project.name}) 잠금을 쥐지 않은 시험은 시계를 바꿀 수 없습니다.`);
}

/**
 * 시험의 서버 시계를 정한다. 다음 서버 `now()` 호출부터 바뀐다. 시각은 ISO(오프셋 포함, 예 `2027-02-27T10:00:00+09:00`)로 준다.
 * running(기본 true)이면 그 시각에서 실제 속도로 흐르고, false면 고정이다. 임시 파일에 쓴 뒤 rename한다(앱이 쓰는 도중의 파일을 읽지 않게).
 */
export function setServerClock(info: TestInfo, input: ClockInput): void {
  assertHoldsClock(info);
  const file = clockFile(info);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ at: new Date(input.at).toISOString(), running: input.running ?? true, setAtMs: Date.now() }), { mode: 0o600 });
  renameSync(tmp, file);
}

/** 시계 앱이 지금 보는 서버 시각(시험 코드가 DB 행의 시각을 서버 시계 기준으로 만들 때 쓴다). 파일이 없으면 실제 시각이다. */
export function serverClockNow(info: TestInfo): Date {
  return createClockReader(clockFile(info))();
}

/** 시계를 끈다(파일을 지우면 앱의 `now()`는 실제 시각). */
export function resetServerClock(info: TestInfo): void {
  assertHoldsClock(info);
  rmSync(clockFile(info), { force: true });
}

const locks = new Map<string, FileLock>();
const lockFor = (info: TestInfo) => {
  const name = `classroom-e2e-clock-${process.env.E2E_DB_PORT ?? "local"}-${info.project.name}`;
  if (!locks.has(name)) locks.set(name, createFileLock(join(tmpdir(), name), `시험 시계(${info.project.name})`));
  return locks.get(name)!;
};

/** 이 파일의 모든 시험을 프로젝트 시계 잠금 안에서 돌리고, 시험이 끝나면 시계를 끈다(시계 앱이 공유 DB에 남기는 다른 날짜의 AI 사용량 행은 AI 잠금 안에서 ai-e2e.ts가 지운다). AI 잠금(exclusiveAiGlobal)보다 먼저 부른다. */
export function exclusiveClock(test: typeof baseTest): void {
  exclusiveWith(test, lockFor, {
    afterAcquire: async (info) => resetServerClock(info),
    beforeRelease: async (info) => resetServerClock(info),
  });
}
