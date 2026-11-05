import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

// ADR 0018 7절(#52): 서버가 정화한 HTML을 innerHTML로 넣는 자리는 RenderedHtml 한 곳뿐이다.
// 다른 곳에서 dangerouslySetInnerHTML(__html)이나 innerHTML·outerHTML·insertAdjacentHTML·createContextualFragment·setHTMLUnsafe·srcdoc·document.write·DOMParser(parseFromString: canvas 모드가 쓰는 문서 밖 파싱)를 쓰면 정화를 거치지 않은 문자열이 들어갈 길이 생긴다.

const root = join(import.meta.dirname, "..", "..");
const ALLOWED = ["src", "components", "problems", "rendered-html.tsx"].join(sep);
const SINKS = /dangerouslySetInnerHTML|__html|\binnerHTML\b|outerHTML|insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|srcdoc|document\.write|DOMParser|parseFromString/i;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "generated" ? [] : sourceFiles(path);
    return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

describe("HTML 주입 자리 (ADR 0018 7절)", () => {
  const files = sourceFiles(join(root, "src")).map((file) => relative(root, file));

  it("dangerouslySetInnerHTML·innerHTML 등은 RenderedHtml 컴포넌트 한 곳에만 있다(__html·srcdoc·createContextualFragment 등 우회 경로 포함)", () => {
    const offenders = files.filter((file) => SINKS.test(readFileSync(join(root, file), "utf8")));
    expect(offenders).toEqual([ALLOWED]);
  });

  it("RenderedHtml은 KaTeX 스타일을 가져온다(수식을 그리는 모든 화면에 따라온다)", () => {
    expect(readFileSync(join(root, ALLOWED), "utf8")).toContain('import "katex/dist/katex.min.css"');
  });
});
