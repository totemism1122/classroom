import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyPdfjsData } from "../../scripts/copy-pdfjs-data";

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

  it("CSP worker-src는 'self'뿐이다(blob: 워커를 쓰지 않는다)", () => {
    expect(read("src/lib/csp.ts")).toMatch(/\["worker-src", \["'self'"\]\]/);
  });

  it("cMap·표준 글꼴을 같은 출처 `/pdfjs/<버전>/` 경로로 지정한다(한글 pdf의 predefined CMap)", () => {
    expect(viewer).toContain("`/pdfjs/${pdfjs.version}/`");
    expect(viewer).toContain("cMapUrl: `${data}cmaps/`");
    expect(viewer).toContain("cMapPacked: true");
    expect(viewer).toContain("standardFontDataUrl: `${data}standard_fonts/`");
  });
});

describe("PDF.js 데이터 파일 복사 (scripts/copy-pdfjs-data.ts)", () => {
  it("버전 폴더 아래에 cmaps·standard_fonts를 복사하고, 이전 버전 폴더는 지운다", () => {
    const to = mkdtempSync(join(tmpdir(), "pdfjs-data-"));
    try {
      mkdirSync(join(to, "9.9.9"));
      const dest = copyPdfjsData(undefined, to);
      const version = JSON.parse(read("package.json")).dependencies["pdfjs-dist"] as string;
      expect(dest).toBe(join(to, version));
      for (const file of ["cmaps/UniKS-UCS2-H.bcmap", "cmaps/KSCms-UHC-H.bcmap", "cmaps/Adobe-Korea1-UCS2.bcmap", "standard_fonts/FoxitSerif.pfb"]) {
        expect(existsSync(join(dest, file)), file).toBe(true);
      }
      expect(existsSync(join(to, "9.9.9"))).toBe(false);
    } finally {
      rmSync(to, { recursive: true, force: true });
    }
  });

  it("빌드·개발·E2E 하네스가 이 복사를 next build·next dev 앞에서 하고, 결과(public/pdfjs)는 git에 올리지 않는다", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
    expect(scripts.build).toMatch(/copy-pdfjs-data\.ts && next build$/);
    expect(scripts.predev).toContain("copy-pdfjs-data.ts");
    expect(read("tests/e2e/support/run.ts")).toMatch(/copy-pdfjs-data\.ts[\s\S]*"next build"/);
    expect(read(".gitignore")).toContain("/public/pdfjs");
  });

  it("운영 이미지(Dockerfile)는 pnpm build로 만들고 그 결과의 public을 runner에 복사한다", () => {
    const dockerfile = read("Dockerfile");
    expect(dockerfile).toContain("pnpm build");
    expect(dockerfile).toContain("COPY --from=build --chown=app:app /app/public ./public");
  });
});
