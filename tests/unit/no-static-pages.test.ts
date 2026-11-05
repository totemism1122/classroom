import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0019: 요청마다 nonce가 다른 CSP는 빌드 때 만든 정적 페이지에 붙일 수 없다. 하위 페이지·레이아웃이 정적으로 돌아가면
// 스크립트에 nonce가 없어 hydration이 조용히 깨진다. 루트 레이아웃의 force-dynamic을 하위에서 되돌리는 선언을 막는다.
const app = join(import.meta.dirname, "..", "..", "src", "app");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const files = sources(app);

describe("src/app은 정적 페이지를 만들지 않는다 (CSP nonce, ADR 0019)", () => {
  it("루트 레이아웃이 dynamic = \"force-dynamic\"을 내보낸다", () => {
    expect(readFileSync(join(app, "layout.tsx"), "utf8")).toMatch(/^export const dynamic = "force-dynamic";/m);
  });

  it("dynamic을 force-dynamic이 아닌 값으로 내보내는 파일이 없다 (force-static·error·auto)", () => {
    const bad = files.filter((f) => {
      const value = /export\s+const\s+dynamic\s*=\s*(\S+?);/.exec(readFileSync(f, "utf8"))?.[1];
      return value !== undefined && value !== '"force-dynamic"';
    });
    expect(bad).toEqual([]);
  });

  it("generateStaticParams·revalidate를 내보내는 파일이 없다 (빌드 때 미리 만들거나 캐시하는 선언)", () => {
    const bad = files.filter((f) => /export\s+(async\s+)?(function|const)\s+(generateStaticParams|revalidate)\b/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });

  it("규칙이 빈 집합에 걸리지 않는다 (app 아래 파일을 읽는다)", () => {
    expect(files.length).toBeGreaterThan(10);
  });
});
