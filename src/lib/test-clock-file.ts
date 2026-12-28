import { readFileSync, statSync } from "node:fs";

// E2E 시험용 서버 시계 파일(ADR 0025 3절). 서버 전용. 파일 내용: { "at": ISO 시각, "running": boolean, "setAtMs": 쓴 순간의 실제 epoch ms }.
// 없거나 비면 실제 시각, JSON이 깨졌거나 필드가 틀리면 예외(시험이 조용히 실제 시각으로 돌지 않게). 다시 읽을지는 mtimeMs·ino·size가 바뀌었는지로 정한다.

export type ClockSpec = { at: string; running: boolean; setAtMs: number };

/** 파일 내용 해석. 비어 있으면 null(실제 시각), 깨졌으면 예외. */
export function parseClockSpec(text: string): ClockSpec | null {
  if (text.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("시험 시계 파일의 JSON이 깨졌다");
  }
  const spec = value as Partial<ClockSpec> | null;
  if (!spec || typeof spec.at !== "string" || Number.isNaN(Date.parse(spec.at))) throw new Error("시험 시계 파일의 at이 올바른 시각이 아니다");
  if (typeof spec.running !== "boolean") throw new Error("시험 시계 파일의 running이 boolean이 아니다");
  if (typeof spec.setAtMs !== "number" || !Number.isFinite(spec.setAtMs)) throw new Error("시험 시계 파일의 setAtMs가 숫자가 아니다");
  return { at: spec.at, running: spec.running, setAtMs: spec.setAtMs };
}

/** 시계 값. running이면 쓴 뒤 흐른 실제 시간만큼 더한다. */
export function clockValue(spec: ClockSpec, realNowMs: number): Date {
  const base = Date.parse(spec.at);
  return new Date(spec.running ? base + (realNowMs - spec.setAtMs) : base);
}

/** 시계 파일을 읽는 함수를 만든다. 호출마다 stat 한 번이고, 파일이 바뀌었을 때만 다시 읽는다. */
export function createClockReader(path: string, realNowMs: () => number = Date.now): () => Date {
  let signature = "";
  let spec: ClockSpec | null = null;
  return () => {
    let next: string;
    try {
      const stat = statSync(path);
      next = `${stat.mtimeMs}:${stat.ino}:${stat.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      signature = "";
      spec = null;
      return new Date(realNowMs());
    }
    if (next !== signature) {
      spec = parseClockSpec(readFileSync(path, "utf8"));
      signature = next;
    }
    return spec ? clockValue(spec, realNowMs()) : new Date(realNowMs());
  };
}
