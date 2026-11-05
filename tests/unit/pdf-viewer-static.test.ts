import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// PDF.js 뷰어가 CSP(ADR 0019)·고정 버전(ADR 0018 이력 #50)과 어긋나지 않게 한다. 렌더 자체는 tests/e2e/student-materials.spec.ts가 두 브라우저에서 본다.

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const viewer = read("src/components/materials/pdf-viewer.tsx");

describe("PDF.js 뷰어 설정", () => {
  it("워커는 번들러가 같은 출처로 내보내는 파일이다(외부 주소·CDN 없음)", () => {
    expect(viewer).toContain('new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url)');
    expect(viewer).not.toMatch(/https?:\/\//);
  });

  it("legacy 빌드를 쓰고 WebAssembly를 끈다(CSP에 'wasm-unsafe-eval'이 없다)", () => {
    expect(viewer).toContain('import("pdfjs-dist/legacy/build/pdf.mjs")');
    expect(viewer).toContain("useWasm: false");
    expect(viewer).not.toMatch(/wasmUrl|isEvalSupported:\s*true/);
  });

  it("pdfjs-dist는 정확한 버전으로 고정돼 있다(^·~ 없음)", () => {
    const version = JSON.parse(read("package.json")).dependencies["pdfjs-dist"] as string;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("CSP worker-src에 'self'가 있어 같은 출처 워커가 허용된다", () => {
    expect(read("src/lib/csp.ts")).toMatch(/\["worker-src", \["'self'"/);
  });
});
