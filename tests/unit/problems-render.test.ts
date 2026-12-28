import type { Root } from "hast";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { fillImageUrls, imagePlaceholder, inspectMarkdown, MARKDOWN_LIMITS, MATH_MAX_CHARS, parseBlobRef, precheckLines, renderMarkdown, SANITIZE_SCHEMA } from "@/modules/problems/render";

// 마크다운 렌더러(ADR 0018 7절): XSS 벡터 표, KaTeX 표본, 그림 참조 변환. 렌더러의 규칙을 같은 스레드에서 시험한다(풀·시간 제한은 render-pool.test.ts, ADR 0020).
// 비용 시험은 결정적인 단언(폴백 모양·위반 코드·사전 검사 거절 여부)만 쓴다. 벽시계 시간 단언은 CI 부하에서 간헐 실패하므로 두지 않는다(ADR 0020 7절).

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const IMG_URL = (id: string) => `/api/courses/C/problems/P/images/${id}`;
const resolveOnly = (...allowed: string[]) => (id: string) => (allowed.includes(id) ? IMG_URL(id) : null);
/** KaTeX 오류 표시: 구문 오류는 katex-error 요소, 정의되지 않은 명령 등은 원문을 KaTeX 기본 오류색(빨강)으로 그린다. */
const KATEX_ERROR = /katex-error|#cc0000/;
const render = (md: string, ...allowed: string[]) => renderMarkdown(md, resolveOnly(...allowed));

/** 출력 HTML에서 실행 가능한 구조가 하나도 없는지 본다(태그 이름·속성 이름 기준). */
function expectInert(html: string, label: string) {
  expect(html, label).not.toMatch(/<(script|iframe|style|form|object|embed|svg|input|button|link|meta|base)\b/i);
  expect(html, label).not.toMatch(/<[^>]*\s(on\w+|srcset|formaction|id|name)\s*=/i);
  // 인라인 style은 KaTeX가 만든 수식 요소에만 있다(수식이 없는 출력에는 style 속성이 없어야 한다).
  if (!html.includes('class="katex')) expect(html, label).not.toMatch(/<[^>]*\sstyle\s*=/i);
  expect(html, label).not.toMatch(/(href|src)\s*=\s*["']?\s*(javascript|data|vbscript|blob):/i);
}

describe("정화 단독: 그림 변환기가 없어도 img의 src는 이 사이트의 `/` 경로만 남는다(#89)", () => {
  const sanitizedSrc = (src: string) => {
    const tree: Root = { type: "root", children: [{ type: "element", tagName: "img", properties: { src, alt: "a" }, children: [] }] };
    const [img] = unified().use(rehypeSanitize, SANITIZE_SCHEMA).runSync(tree).children;
    return img?.type === "element" ? img.properties.src : undefined;
  };

  it.each([
    "https://evil.host/x.png",
    "http://evil.host/x.png",
    "HTTPS://evil.host/x.png",
    "HtTp://evil.host/x.png",
    "https:evil.host/x.png",
    " https://evil.host/x.png",
    "ht\ttps://evil.host/x.png",
    "//evil.host/x.png",
    " //evil.host/x.png",
    "/\\evil.host/x.png",
    "\\\\evil.host\\x.png",
    "/\t/evil.host/x.png",
    "/\n/evil.host/x.png",
    "/\r/evil.host/x.png",
    "\t//evil.host/x.png",
    "data:image/png;base64,AAAA",
    "DATA:image/svg+xml,<svg/>",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "vbscript:x",
    `blob:${ID}`,
    "evil.host/x.png",
    "",
  ])("%j는 지워진다", (src) => {
    expect(sanitizedSrc(src)).toBeUndefined();
  });

  it.each([imagePlaceholder(ID), IMG_URL(ID)])("내부 그림 주소 %s는 남는다", (src) => {
    expect(sanitizedSrc(src)).toBe(src);
  });

  it("그림 변환기를 뺀 마크다운 파이프라인에서도 외부 주소는 나가지 않는다", async () => {
    const md = "![a](https://evil.host/1.png) ![b](//evil.host/2.png) ![c][r] ![d](DATA:image/png;base64,AAAA)\n\n[r]: HTTP://evil.host/3.png";
    const html = String(await unified().use(remarkParse).use(remarkRehype).use(rehypeSanitize, SANITIZE_SCHEMA).use(rehypeStringify).process(md));
    expect(html).not.toContain("src=");
    expect(html).not.toContain("evil.host");
  });
});

describe("XSS 벡터 표: 위험한 입력은 실행 가능한 요소·속성으로 나가지 않는다", () => {
  const vectors: [string, string][] = [
    ["script 태그", "<script>alert(1)</script>"],
    ["대문자 SCRIPT", "<SCRIPT SRC=//evil.host/x.js></SCRIPT>"],
    ["img onerror", `<img src=x onerror="alert(1)">`],
    ["마크다운 img + onerror 꼬리", `![a](x" onerror="alert(1))`],
    ["svg onload", `<svg onload=alert(1)>`],
    ["iframe", `<iframe src="https://evil.host/"></iframe>`],
    ["iframe srcdoc", `<iframe srcdoc="<script>alert(1)</script>"></iframe>`],
    ["style 태그", "<style>body{display:none}</style>"],
    ["style 속성", `<p style="position:fixed;inset:0">x</p>`],
    ["form", `<form action="https://evil.host/"><input name=a><button>go</button></form>`],
    ["javascript: 링크", "[클릭](javascript:alert(1))"],
    ["JaVaScRiPt: 링크(대소문자·공백)", "[클릭](JaVa\tScRiPt:alert(1))"],
    ["data: 링크", "[클릭](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)"],
    ["vbscript: 링크", "[클릭](vbscript:msgbox(1))"],
    ["참조형 javascript: 링크", "[클릭][x]\n\n[x]: javascript:alert(1)"],
    ["autolink javascript:", "<javascript:alert(1)>"],
    ["javascript: 이미지", "![a](javascript:alert(1))"],
    ["data: 이미지", "![a](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)"],
    ["외부 https 이미지(추적 픽셀)", "![a](https://evil.host/pixel.png)"],
    ["스킴 없는 외부 이미지", "![a](//evil.host/pixel.png)"],
    ["상대 경로 이미지", "![a](/api/admin/courses)"],
    ["blob 이미지 속성 주입", `![a](blob:${ID} "x" onerror="alert(1)")`],
    ["id·name(DOM 덮어쓰기)", `<a id="x" name="y">z</a><p id="cookie">q</p>`],
    ["HTML 주석·CDATA", "<!-- <script>alert(1)</script> --><![CDATA[<script>alert(1)</script>]]>"],
    ["수식 안의 HTML", "$<script>alert(1)</script>$"],
    ["수식 \\href javascript", "$\\href{javascript:alert(1)}{x}$"],
    ["수식 \\includegraphics", "$\\includegraphics{https://evil.host/x.png}$"],
    ["수식 \\htmlClass·\\htmlStyle", "$\\htmlStyle{color:red}{x}$ $\\htmlClass{a}{y}$ $\\htmlId{z}{w}$"],
    ["코드 블록 안의 태그", "```html\n<script>alert(1)</script>\n```"],
    ["표 셀의 태그", "| a |\n|---|\n| <img src=x onerror=alert(1)> |"],
    ["제목 안의 태그", "# <img src=x onerror=alert(1)>"],
  ];

  it.each(vectors)("%s", async (label, md) => {
    expectInert(await render(md, ID), label);
  });

  it("CSP img-src가 여는 영상 썸네일 호스트의 이미지도 본문에서는 지워진다: 허용 목록이 넓어져도 외부 이미지가 열리지 않는다(#83)", async () => {
    const hosts = ["https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg", "https://i.vimeocdn.com/video/452001751-d?w=640"];
    for (const url of hosts) {
      for (const md of [`![a](${url})`, `![a][r]

[r]: ${url}`, `<img src="${url}">`, `[![a](${url})](https://example.com)`]) {
        const html = await render(`앞 ${md}

뒤`, ID);
        expect(html, md).not.toMatch(/<img/i);
        expect(html, md).toContain("앞");
      }
    }
  });

  it("태그처럼 생긴 글자는 사라지지 않고 이스케이프된 글자로 나온다", async () => {
    const html = await render("<script>alert(1)</script>");
    expect(html).toBe("<p>&#x3C;script>alert(1)&#x3C;/script></p>");
    expect(await render("x<y and z>w")).toBe("<p>x&#x3C;y and z>w</p>");
  });

  it("http·https 링크만 링크로 남고 새 창·noopener로 열린다", async () => {
    expect(await render("[a](https://example.com/p?q=1)")).toBe(
      `<p><a href="https://example.com/p?q=1" rel="noopener noreferrer" target="_blank">a</a></p>`,
    );
    expect(await render("[a](http://example.com)")).toContain(`rel="noopener noreferrer" target="_blank"`);
    for (const md of ["[a](/admin)", "[a](//evil.host/x)", "[a](#top)", "[a](mailto:x@y.z)", "[a](ftp://x/y)"]) {
      expect(await render(md), md).toBe("<p>a</p>"); // 링크는 풀리고 글자만 남는다
    }
  });

  it("각주·태스크 목록·자동 링크·단일 물결표 취소선은 켜지 않는다", async () => {
    expect(await render("a[^1]\n\n[^1]: 각주")).not.toContain("<section");
    expect(await render("- [x] 완료")).not.toContain("<input");
    expect(await render("www.example.com")).not.toContain("<a");
    expect(await render("3~5개와 7~9개")).toBe("<p>3~5개와 7~9개</p>");
  });

  it("표·취소선·목록·인용·코드·제목은 쓸 수 있다(h1은 h2로)", async () => {
    expect(await render("~~틀림~~")).toBe("<p><del>틀림</del></p>");
    const table = await render("| 가 | 나 |\n|:--|--:|\n| 1 | 2 |");
    expect(table).toContain("<table>");
    expect(table).toContain(`<th align="left">가</th>`);
    expect(table).toContain(`<td align="right">2</td>`);
    expect(await render("# 큰 제목\n\n### 작은 제목")).toBe("<h2>큰 제목</h2>\n<h3>작은 제목</h3>");
    expect(await render("1. a\n2. b\n\n> 인용\n\n`코드`")).toMatch(/<ol>[\s\S]*<blockquote>[\s\S]*<code>코드<\/code>/);
    expect(await render("```js\nlet a = 1\n```")).toBe("<pre><code>let a = 1\n</code></pre>"); // language-js class는 지워진다
  });
});

describe("KaTeX", () => {
  it.each([
    ["분수", "$\\frac{a}{b}$", /class="katex"/],
    ["제곱근", "$\\sqrt{x^2+1}$", /class="katex"/],
    ["합·적분", "$\\sum_{i=1}^{n} i = \\int_0^1 x\\,dx$", /class="katex"/],
    ["행렬", "$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$", /class="katex"/],
    ["그리스 문자·부등호", "$\\alpha \\le \\beta$", /class="katex"/],
    ["디스플레이 수식", "$$\n\\lim_{x\\to 0} \\frac{\\sin x}{x} = 1\n$$", /class="katex-display"/],
    ["펜스 math 블록", "```math\nx^2 + y^2 = r^2\n```", /class="katex-display"/],
  ])("%s", async (_label, md, pattern) => {
    const html = await render(md);
    expect(html).toMatch(pattern);
    expect(html).not.toContain("katex-error");
  });

  it("글 사이의 수식과 한글이 함께 나온다", async () => {
    const html = await render("이차방정식 $x^2-5x+6=0$의 해는 $x=2,3$이다.");
    expect(html).toContain("이차방정식 ");
    expect(html.match(/class="katex"/g)).toHaveLength(2);
  });

  it("KaTeX 오류는 throw하지 않고 원문을 빨간 글씨로 표시한다", async () => {
    const html = await render("앞 $\\frac{1}{$ 뒤");
    expect(html).toMatch(KATEX_ERROR);
    expect(html).toContain("\\frac{1}{");
    expect(html).toContain("앞 ");
    expect(html).toContain(" 뒤");
    for (const bad of ["$\\undefinedcommand{x}$", "$$\n\\begin{matrix} a\n$$", "$\\frac$"]) {
      await expect(render(bad)).resolves.toMatch(KATEX_ERROR);
    }
  });

  it("trust false: 링크·그림·HTML 삽입 명령은 실행되지 않고 오류 원문이 된다", async () => {
    for (const md of ["$\\href{https://evil.host/}{x}$", "$\\url{https://evil.host/}$", "$\\includegraphics{https://evil.host/x.png}$"]) {
      const html = await render(md);
      expect(html, md).toMatch(KATEX_ERROR);
      expect(html, md).not.toMatch(/<a\b|<img\b/);
    }
  });

  it("재귀 폭발 매크로 정의는 정의 자체를 막아 원문으로 끝난다(\"수식의 매크로 정의는 쓸 수 없다\")", async () => {
    expect(await render("$\\def\\a{\\a\\a}\\a$")).toMatch(/^<pre><code>/);
  });

  it(`수식 하나가 ${MATH_MAX_CHARS}자를 넘으면 수식으로 그리지 않고 원문을 코드로 보여 준다`, async () => {
    const ok = await render(`$${"x+".repeat(MATH_MAX_CHARS / 2 - 1)}x$`); // 정확히 상한
    expect(ok).toContain('class="katex"');
    const over = await render(`$${"x+".repeat(MATH_MAX_CHARS / 2)}x$`); // 2,001자: 한 수식의 상한은 넘고 필드 합계 상한은 안이다
    expect(over).not.toContain("katex");
    expect(over).toContain("<code>x+x+");
    const fence = await render("```math\n" + "y".repeat(MATH_MAX_CHARS + 1) + "\n```"); // 펜스 수식도 같은 규칙
    expect(fence).not.toContain("katex");
    expect(fence).toMatch(/^<pre><code>y+\n<\/code><\/pre>$/);
    expect(await render("```math\nx^2\n```")).toContain("katex-display"); // 대조: 상한 안의 펜스는 수식이다
    const overBlock = await render(`$$\n${"y".repeat(MATH_MAX_CHARS + 1)}\n$$`);
    expect(overBlock).not.toContain("katex");
    expect(overBlock).toContain("<pre><code>y");
  });

  it("글꼴·CSS는 자체 호스팅이다: KaTeX CSS의 글꼴은 모두 같은 폴더의 상대 파일이고 data: URL이 없다", async () => {
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const css = readFileSync(createRequire(import.meta.url).resolve("katex/dist/katex.min.css"), "utf8");
    const urls = [...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^fonts\/KaTeX_[\w-]+\.(woff2|woff|ttf)$/);
  });

  // rehype-katex는 KaTeX가 만든 문자열을 parse5(hast-util-from-html)로 다시 읽어 트리에 넣는다. parse5 버전이 바뀌어도 SVG·MathML·보조 평면 글자가 그대로여야 한다.
  it("KaTeX 출력을 다시 읽어도 SVG·MathML·보조 평면 글자가 그대로다", async () => {
    const html = await render("$\\sqrt{2} + \\text{넓이 😀𝑨} < 3$");
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(html).toContain('viewBox="0 0 400000 1080"');
    expect(html).toContain('<math xmlns="http://www.w3.org/1998/Math/MathML">');
    expect(html).toContain('<annotation encoding="application/x-tex">\\sqrt{2} + \\text{넓이 😀𝑨} &#x3C; 3</annotation>');
    expect(html).toContain("<mtext>넓이\u00a0😀𝑨</mtext>");
  });
});

describe("그림 참조 변환", () => {
  it("blob:<id>는 허용된 그림이면 이 문항의 그림 주소로 바뀌고 alt만 남는다", async () => {
    expect(await render(`![삼각형 그림](blob:${ID})`, ID)).toBe(`<p><img src="${IMG_URL(ID)}" alt="삼각형 그림"></p>`);
    expect(await render(`![a](blob:${ID} "제목")`, ID)).toBe(`<p><img src="${IMG_URL(ID)}" alt="a"></p>`);
  });

  it("그 문항이 참조하지 않는 blob, uuid가 아닌 값, 대문자 id의 그림은 지운다", async () => {
    expect(await render(`앞![a](blob:${OTHER})뒤`, ID)).toBe("<p>앞뒤</p>");
    for (const md of ["![a](blob:not-a-uuid)", `![a](blob:${ID.toUpperCase()})`, "![a](blob:../../etc/passwd)"]) expect(await render(md, ID), md).toBe("<p></p>");
  });

  it("참조형 이미지도 같은 규칙이다", async () => {
    expect(await render(`![a][p]\n\n[p]: blob:${ID}`, ID)).toContain(`src="${IMG_URL(ID)}"`);
    expect(await render(`![a][p]\n\n[p]: https://evil.host/x.png`, ID)).not.toContain("<img");
  });

  it("링크 안의 이미지, 표 안의 이미지도 변환된다", async () => {
    expect(await render(`| 그림 |\n|---|\n| ![a](blob:${ID}) |`, ID)).toContain(`<td><img src="${IMG_URL(ID)}" alt="a"></td>`);
  });

  it("parseBlobRef는 blob: 스킴과 소문자 uuid만 받는다", () => {
    expect(parseBlobRef(`blob:${ID}`)).toBe(ID);
    for (const bad of [ID, `blob:${ID}x`, ` blob:${ID}`, `BLOB:${ID}`, `blob:${ID.toUpperCase()}`, "blob:", `https://x/blob:${ID}`]) expect(parseBlobRef(bad), bad).toBeNull();
  });
});

describe("그림 자리표시자(ADR 0020 5절): 저장용 HTML은 자리표시자를 쓰고 응답 때 주소로 치환한다", () => {
  const stored = (md: string, ...allowed: string[]) => renderMarkdown(md, (blobId) => (allowed.includes(blobId) ? imagePlaceholder(blobId) : null));

  it("허용된 blob은 `<img src=\"/blob-ref/<id>\" alt>`로 저장되고, 그 밖의 blob은 지워진다", async () => {
    const html = await stored(`![그림 설명](blob:${ID}) ![다른](blob:${OTHER})`, ID);
    expect(html).toContain(`<img src="/blob-ref/${ID}" alt="그림 설명">`);
    expect(html).not.toContain(OTHER);
  });

  it("fillImageUrls는 자리표시자를 응답의 주소로 바꾼다(강좌·역할마다 다른 주소)", async () => {
    const html = await stored(`![a](blob:${ID})\n\n![b](blob:${ID})`, ID);
    const teacher = fillImageUrls(html, (id) => `/api/admin/problems/P/images/${id}`);
    const student = fillImageUrls(html, (id) => `/api/courses/C/problems/P/images/${id}`);
    expect(teacher.match(new RegExp(`src="/api/admin/problems/P/images/${ID}"`, "g"))).toHaveLength(2);
    expect(student.match(new RegExp(`src="/api/courses/C/problems/P/images/${ID}"`, "g"))).toHaveLength(2);
    expect(teacher).not.toContain("/blob-ref/");
    expect(fillImageUrls("<p>그림 없음</p>", () => "x")).toBe("<p>그림 없음</p>");
  });

  it("사용자 입력은 자리표시자 모양을 만들 수 없다: 글자·코드·alt·링크·수식 어디에 써도 치환되지 않는다", async () => {
    const forged = `<img src="/blob-ref/${ID}"`;
    const md = [
      forged, // 글(<가 &lt;로 나간다)
      "`" + forged + "`", // 코드
      "```\n" + forged + "\n```", // 코드 블록
      `![${forged}](blob:${ID})`, // alt (따옴표가 이스케이프된다)
      `![x" src="/blob-ref/${OTHER}](blob:${ID})`,
      `[${forged}](https://example.com/?q=${encodeURIComponent(forged)})`,
      "$" + forged + "$",
      `| ${forged} |\n| - |\n| ${forged} |`,
    ].join("\n\n");
    const html = await stored(md, ID);
    // 만들어진 img는 이미지 변환기가 만든 둘뿐(alt에 따옴표를 넣은 것과 원래 것)이고, 나머지는 글자로 이스케이프되어 있다
    const imgs = html.match(/<img [^>]*>/g) ?? [];
    expect(imgs).toHaveLength(2);
    for (const img of imgs) expect(img).toMatch(new RegExp(`^<img src="/blob-ref/${ID}" alt="[^"]*">$`));
    const filled = fillImageUrls(html, (id) => `/u/${id}`);
    // 치환은 변환기가 만든 두 요소에서만 일어난다
    expect(filled.match(/src="\/u\//g)).toHaveLength(2);
    expect(filled).not.toContain(`/u/${OTHER}`);
  });
});

describe("inspectMarkdown: 그림 참조는 렌더가 그리는 이미지와 같은 해석에서 뽑는다", () => {
  const refs = (md: string) => {
    const result = inspectMarkdown(md);
    expect(result.violation, md).toBeNull();
    return result.refs.sort();
  };

  it("이미지와 이미지가 쓰는 참조 정의의 blob id를 중복 없이 뽑는다", () => {
    expect(refs(`![a](blob:${ID}) ![b](blob:${ID}) ![c][p]\n\n[p]: blob:${OTHER}`)).toEqual([ID, OTHER].sort());
  });

  it("코드·수식·일반 글자 안의 blob:은 참조가 아니다", () => {
    expect(refs(`\`![a](blob:${ID})\`\n\n\`\`\`\n![a](blob:${ID})\n\`\`\`\n\n글자 blob:${ID}\n\n$\\text{![a](blob:${ID})}$`)).toEqual([]);
  });

  it("blob이 아닌 이미지·형식이 틀린 id는 참조가 아니다", () => {
    expect(refs(`![a](https://evil.host/x.png) ![b](blob:${ID.toUpperCase()}) ![c](blob:zzz)`)).toEqual([]);
  });

  it("쓰이지 않은 정의·링크로만 쓰인 정의는 참조가 아니다", () => {
    expect(refs(`[p]: blob:${ID}`)).toEqual([]);
    expect(refs(`[링크][p]\n\n[p]: blob:${ID}`)).toEqual([]);
  });

  it("같은 이름의 정의가 둘이면 첫 정의만 쓰인다(렌더와 같다)", async () => {
    const md = `![a][p]\n\n[p]: blob:${ID}\n[p]: blob:${OTHER}`;
    expect(refs(md)).toEqual([ID]);
    const html = await render(md, ID, OTHER);
    expect(html).toContain(IMG_URL(ID));
    expect(html).not.toContain(IMG_URL(OTHER));
  });

  it("추출된 참조는 렌더가 허용하면 모두 이미지로 그려진다(추출과 렌더가 어긋나지 않는다)", async () => {
    for (const md of [`![a](blob:${ID})`, `![a][p]\n\n[p]: blob:${ID}`, `| g |\n|--|\n| ![a](blob:${ID}) |`, `> ![a](blob:${ID} "t")`]) {
      const found = refs(md);
      expect(found, md).toEqual([ID]);
      expect(await render(md, ...found), md).toContain(IMG_URL(ID));
    }
  });

  it("비용 상한을 넘으면 위반(코드와 안내)을 돌려주고 참조는 비운다", () => {
    const { maxDepth, maxTableColumns, maxTableCells, maxMathChars } = MARKDOWN_LIMITS;
    const cases: [string, string][] = [
      [`${">".repeat(maxDepth + 1)} x`, "markdown_too_deep"],
      [`${">".repeat(4000)} x`, "markdown_too_deep"],
      [`|${"h|".repeat(maxTableColumns + 1)}\n|${"-|".repeat(maxTableColumns + 1)}\n`, "markdown_table_too_large"],
      [`|a|b|\n|-|-|\n${"|1|2|\n".repeat(maxTableCells / 2 + 1)}`, "markdown_table_too_large"],
      [`$${"x".repeat(maxMathChars + 1)}$`, "markdown_math_too_long"],
      ["```math\n" + "x".repeat(maxMathChars + 1) + "\n```", "markdown_math_too_long"],
      [Array.from({ length: 4 }, () => `$${"x".repeat(900)}$`).join("\n\n"), "markdown_math_too_long"], // 합계
    ];
    for (const [md, code] of cases) {
      const result = inspectMarkdown(`${md}\n\n![a](blob:${ID})`);
      expect(result.violation?.code, code).toBe(code);
      expect(result.violation?.message.length).toBeGreaterThan(10);
      expect(result.refs).toEqual([]);
    }
  });

  it("상한 안(깊이 한도 근처·열 20개 표·수식 합계 한도 그대로)은 통과한다", () => {
    expect(inspectMarkdown(`${">".repeat(MARKDOWN_LIMITS.maxDepth - 2)} x`).violation).toBeNull();
    expect(inspectMarkdown(`|${"h|".repeat(20)}\n|${"-|".repeat(20)}\n|${"1|".repeat(20)}\n`).violation).toBeNull();
    expect(inspectMarkdown(`$${"x".repeat(MARKDOWN_LIMITS.maxMathChars)}$`).violation).toBeNull();
  });
});

// 렌더 비용 상한(#64 리뷰): 저장은 파싱만 하므로 렌더가 문항 하나 때문에 서버를 죽이거나 단원 전체를 500으로 만들면 안 된다.
// 실제 재현은 열 2,500개 표(힙 OOM)·`>` 4,000개(RangeError)·1,999자 수식 10개(1.6초·3MB)다. 여기서는 같은 모양을 작게 줄여 폴백 모양·출력 크기로 단언한다.
describe("렌더 비용 상한: 넘으면 원문을 이스케이프해 보여 주고 던지지 않는다", { timeout: 60_000 }, () => {
  const fallback = (html: string, md: string) => {
    expect(html.startsWith("<pre><code>"), html.slice(0, 60)).toBe(true);
    expect(html).not.toMatch(/<(table|blockquote|span class="katex)/);
    expect(html.length).toBeLessThan(md.length * 6 + 100); // 이스케이프한 원문 크기 안이다
  };

  it("(a) 넓은 표: 열 수를 상한으로 거른다(셀이 열 수만큼 채워져 출력이 폭발하던 입력)", async () => {
    const cols = 100;
    const md = `|${"h|".repeat(cols)}\n|${"-|".repeat(cols)}\n${"x\n".repeat(150)}`;
    fallback(await render(md), md);
  });

  it("(a') 셀이 너무 많은 표도 거른다(열은 상한 안)", async () => {
    const md = `|a|b|c|d|\n|-|-|-|-|\n${"|1|2|3|4|\n".repeat(600)}`;
    fallback(await render(md), md);
  });

  it("(b) 인용 중첩 4,000단계는 던지지 않고 원문이 나온다", async () => {
    const md = `${">".repeat(4000)} x`;
    fallback(await render(md), md);
    const lists = Array.from({ length: 60 }, (_, i) => `${"  ".repeat(i)}- a`).join("\n");
    fallback(await render(lists), lists); // 목록 중첩도 같은 상한
  });

  it("(c) 펜스 math(```math)도 수식 규칙을 받는다: 상한을 넘으면 수식으로 그리지 않는다", async () => {
    const md = "```math\n" + "x+".repeat(3000) + "x\n```";
    const html = await render(md);
    expect(html).not.toContain("katex");
    expect(html.length).toBeLessThan(md.length * 6 + 100);
  });

  it("(c') 수식이 필드 전체로 너무 많으면 거른다(1,999자 수식 10개)", async () => {
    const md = Array.from({ length: 10 }, () => `$${"x+".repeat(999)}x$`).join("\n\n");
    fallback(await render(md), md);
  });

  it("상한 안의 입력은 그대로 렌더된다(깊이 상한 근처의 중첩·열 20개 표·수식 여러 개)", async () => {
    expect(await render(`${">".repeat(20)} x`)).toContain("<blockquote>");
    const wide = `|${"h|".repeat(20)}\n|${"-|".repeat(20)}\n|${"1|".repeat(20)}\n`;
    expect(await render(wide)).toContain("<table>");
    const formulas = Array.from({ length: 30 }, (_, i) => `$x_{${i}}^2$`).join(" ");
    expect((await render(formulas)).match(/class="katex"/g)).toHaveLength(30);
  });

  // 컨테이너(인용·목록·표·펜스)가 많은 글은 remark-parse가 비선형으로 느려진다(5만 자 인용 5,500개가 2~7초). 줄 단위 사전 검사가 파서를 부르기 전에 거른다(#49).
  it("(d) 컨테이너 표지 합계·전체 줄 상한: 넘으면 사전 검사가 거절해 파서를 부르지 않고 원문이 나오며, 저장은 markdown_too_many_blocks다", async () => {
    const { maxContainerMarkers: M, maxLines } = MARKDOWN_LIMITS;
    for (const md of [
      "> 인용문입니다.\n\n".repeat(5_500), // 지난 2~7초 입력
      "> > 인용\n".repeat(M / 2 + 1), // 줄마다 표지 2개
      "- ".repeat(10).concat("항목\n").repeat(M / 10 + 1), // 한 줄 중첩 10단
      "1) 항목\n".repeat(M + 1),
      "```\nx\n```\n".repeat(M / 2 + 1),
      "| a |\n| - |\n\n".repeat(M + 1),
      "가\n".repeat(maxLines + 1),
      // `\r` 단독·`\r\n`도 줄 끝이다(micromark와 같다): 줄 수·표지 검사를 피하지 못한다
      "> a\r\r".repeat(4_000),
      "> a\r".repeat(8_000),
      "- a\r\n\r\n".repeat(3_000),
    ]) {
      expect(precheckLines(md)?.code, "파서 전의 사전 검사가 거절한다").toBe("markdown_too_many_blocks");
      fallback(await render(md), md);
      const inspected = inspectMarkdown(md);
      expect(inspected.violation?.code).toBe("markdown_too_many_blocks");
      expect(inspected.refs).toEqual([]);
    }
  });

  it("(d') 줄 사이에 걸친 `\\r`·`\\r\\n` 줄바꿈도 표지·줄을 센다: 정상 크기의 `\\r\\n` 글은 그대로 통과한다", async () => {
    expect(inspectMarkdown("- a\r\n".repeat(300)).violation).toBeNull();
    expect(inspectMarkdown("가\r".repeat(MARKDOWN_LIMITS.maxLines)).violation).toBeNull();
    expect(inspectMarkdown("가\r".repeat(MARKDOWN_LIMITS.maxLines + 1)).violation?.code).toBe("markdown_too_many_blocks");
    expect(inspectMarkdown("가\r\n".repeat(MARKDOWN_LIMITS.maxLines + 1)).violation?.code).toBe("markdown_too_many_blocks");
    expect(inspectMarkdown("가\n나\r다\r\n라").violation).toBeNull();
  });

  it("(d'') 표지 합계·전체 줄 상한 바로 아래(평평한 목록 2,000항목 포함)와 정상적인 문항(목록·표·수식·인용)은 그대로 렌더되고 저장된다", async () => {
    const { maxContainerMarkers: M, maxLines } = MARKDOWN_LIMITS;
    expect(inspectMarkdown("- 항목\n".repeat(M)).violation).toBeNull();
    expect(inspectMarkdown("> 인용\n\n".repeat(M / 2)).violation).toBeNull();
    expect(inspectMarkdown("가\n".repeat(maxLines - 1) + "가").violation).toBeNull();
    const problem = "다음 중 옳은 것은?\n\n1. $x^2$\n2. $x^3$\n3. $\\frac{1}{2}$\n\n| 값 | 결과 |\n| - | - |\n| 1 | 2 |\n\n> 힌트: 인수분해\n";
    expect(inspectMarkdown(problem).violation).toBeNull();
    const html = await render(problem);
    expect(html).toContain("<ol>");
    expect(html).toContain("<table>");
    expect(html).toContain("<blockquote>");
  });

  it("렌더 중에 어떤 오류가 나도 던지지 않고 원문을 이스케이프해 보여 준다", async () => {
    const html = await renderMarkdown('![a](blob:0f8fad5b-d9cb-469f-a165-70867728950e) <b>&"x"</b>', () => {
      throw new Error("boom");
    });
    expect(html).toMatch(/^<pre><code>/);
    expect(html).not.toContain("<b>");
    expect(html).toContain("&#x3C;b&#x3E;&#x26;&#x22;x&#x22;&#x3C;/b&#x3E;");
  });
});

// 매크로 우회(#64 재리뷰): 수식 글자 수 상한은 입력 길이만 재므로, KaTeX 매크로 정의(\def 등)로 짧은 입력이 매우 긴 출력으로 펼쳐지는 것을 막지 못한다.
// maxExpand는 펼치는 횟수만 셀 뿐 펼친 결과의 길이는 막지 못한다. 실제 재현은 2,000자 수식이 렌더 9.2초·출력 13MB·힙 1GB, 700자 3단 중첩이 힙 고갈이다.
// 그래서 수식에서 매크로 정의 명령 자체를 막는다(저장 400, 렌더는 원문). 여기서는 같은 모양을 작게 줄여 동작으로 단언한다.
describe("수식의 매크로 정의는 쓸 수 없다", () => {
  const body = "x+".repeat(100);
  const expandOnce = `\\def\\a{${body}}${"\\a".repeat(45)}`; // 입력 짧고 출력 45배
  const nested = "\\def\\a{x+x+x+x+x+x+x+x+x+x}\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}\\c\\c\\c";

  const macroViolation = (md: string) => inspectMarkdown(md).violation?.code;

  it("재현 벡터: 저장 검사가 markdown_math_macro로 막고, 렌더는 던지지 않고 원문을 돌려준다", async () => {
    for (const math of [expandOnce, nested]) {
      for (const md of [`$${math}$`, `$$\n${math}\n$$`, "```math\n" + math + "\n```"]) {
        expect(macroViolation(md), md.slice(0, 40)).toBe("markdown_math_macro");
        const html = await render(md);
        expect(html.startsWith("<pre><code>"), md.slice(0, 40)).toBe(true);
        expect(html).not.toContain("katex");
        expect(html.length).toBeLessThan(md.length * 6 + 100);
      }
    }
    expect(inspectMarkdown(`$${expandOnce}$`).violation?.message).toBe("수식에서 매크로 정의는 쓸 수 없습니다.");
  });

  it.each([
    ["\\def", "\\def\\a{x}\\a"],
    ["\\gdef", "\\gdef\\a{x}\\a"],
    ["\\edef", "\\edef\\a{x}\\a"],
    ["\\xdef", "\\xdef\\a{x}\\a"],
    ["\\let", "\\let\\a=x \\a"],
    ["\\futurelet", "\\futurelet\\a x y"],
    ["\\newcommand", "\\newcommand{\\a}{x}\\a"],
    ["\\newcommand*", "\\newcommand*{\\a}{x}\\a"],
    ["\\renewcommand", "\\renewcommand{\\a}{x}\\a"],
    ["\\providecommand", "\\providecommand{\\a}{x}\\a"],
    ["\\global", "\\global\\a"],
    ["\\csname(\\def를 만든다)", "\\csname def\\endcsname\\a{x}\\a"],
    ["\\@newcommand(내부 매크로)", "\\@newcommand{\\a}{x}\\a"],
    ["공백·줄바꿈이 낀 정의", "\\def \\a{x}\n\\a"],
    ["\\def 뒤 주석", "\\def%주석\n\\a{x}\\a"],
    ["글 상자 안의 정의", "\\text{\\def\\a{x}\\a}"],
    ["그룹 안의 정의", "{\\def\\a{x}\\a}"],
    ["주석 줄 다음 줄의 정의", "x % 주석\n\\def\\a{x}"],
  ])("%s는 거부한다", (_label, math) => {
    for (const md of [`$${math}$`, `$$\n${math}\n$$`, "```math\n" + math + "\n```"]) expect(macroViolation(md), md).toBe("markdown_math_macro");
  });

  it("KaTeX가 다르게 읽는 모양은 막지 않는다: 주석 안의 \\def, \\ def(제어 공백), \\\\def(줄바꿈 뒤 글자), \\%def, 이름이 더 긴 명령, 수식 밖의 글", () => {
    for (const math of ["x % \\def\\a{x}\n+y", "\\ def", "a\\\\def", "\\%def", "\\defined", "\\letter", "\\globally", "\\delta+\\det A+\\deg p+\\Delta", "\\newcommands"]) {
      expect(macroViolation(`$${math}$`), math).toBeUndefined();
    }
    expect(macroViolation("글에서 \\def 같은 명령을 설명한다. `\\def` 코드도 괜찮다.")).toBeUndefined(); // 수식이 아니다
  });

  it("정상 수식 표본은 그대로 렌더된다(maxExpand를 낮춰도 깨지지 않는다)", async () => {
    for (const md of [
      "$\\frac{a}{b}+\\sqrt{x^2+1}+\\sum_{i=1}^{n} i = \\int_0^1 x\\,dx$",
      "$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$",
      "$\\alpha \\le \\beta \\implies \\gamma \\ne \\delta \\ldots \\cdots$",
      "$$\n\\begin{cases} x+y=1 \\\\ x-y=3 \\end{cases}\n$$",
      "$\\binom{n}{k} = \\frac{n!}{k!(n-k)!} \\pmod{7}$",
      "$" + Array.from({ length: 40 }, (_, i) => `a_{${i}}`).join("+") + "$",
    ]) {
      const html = await render(md);
      expect(html, md).toContain('class="katex');
      expect(html, md).not.toMatch(KATEX_ERROR);
    }
  });

  it("내장 매크로(\\ldots 등)를 많이 쓰는 수식은 정상 렌더된다: maxExpand는 재귀 확장만 막고 나열은 막지 않는다", async () => {
    const html = await render(`$${"\\ldots".repeat(300)}$`); // 1,800자
    expect(html).toContain('class="katex"');
    expect(html).not.toMatch(KATEX_ERROR);
  });
});
