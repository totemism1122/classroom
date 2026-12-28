import type { Root as HastRoot } from "hast";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import rehypeKatex from "rehype-katex";
import rehypeSanitize, { type Options as SanitizeOptions } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified, type Processor } from "unified";
import { formatNumber } from "../../lib/format-number.ts";

// 마크다운 렌더러(ADR 0018 7절). 서버에서 렌더하고 정화한 HTML만 클라이언트에 준다.
// 파이프라인: remark-parse(+표·취소선, 원시 HTML 구문 끔) → remark-math → remark-rehype → blob 그림 변환 → rehype-sanitize(허용 목록)
//            → 마무리(링크·빈 class) → rehype-katex → rehype-stringify. sanitize가 KaTeX보다 앞이라 KaTeX가 만드는 마크업(class·style·svg)은 허용 목록에 없어도 된다.
// 정화는 트리(AST) 기준이다. 정규식으로 HTML을 치환하는 곳은 없다.

export const MATERIAL_BODY_MAX_CHARS = 50_000;
export const PROBLEM_FIELD_MAX_CHARS = 20_000;
/**
 * 시험 전용: 이 글을 받은 worker가 NODE_ENV가 "test"일 때만 끝나지 않게 막힌다(render-worker.ts). 시간 초과 시험은 입력의 비용(CI 머신의 속도)에 기대지 않고 이 글로 시간 초과를 만든다(ADR 0020 7절).
 * 운영·개발 서버에서는 평범한 글자로 처리된다.
 */
export const TEST_BLOCK_SOURCE = "__RENDER_WORKER_TEST_BLOCK__";
/** 수식 하나의 길이 상한(글자). 넘으면 수식으로 그리지 않고 원문을 코드로 보여 준다. */
export const MATH_MAX_CHARS = 2_000;
/**
 * 렌더러 출력의 버전. 문항·자료 행에 저장해 둔 렌더 결과(body_html 등)는 행의 render_version이 이 값과 같을 때만 유효하다.
 * 출력이 달라지는 변경(허용 목록·KaTeX 버전·옵션·그림 자리표시자 형식)은 이 값을 올리고 worker를 재시작해 백필(render-backfill.ts)을 돌린다. ADR 0020 4절.
 */
export const RENDER_VERSION = 1;

const UUID_LOWER = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BLOB_REF = new RegExp(`^blob:(${UUID_LOWER})$`);

/** `blob:<id>` 참조에서 id를 뽑는다. 스킴이 다르거나 id가 소문자 uuid가 아니면 null. */
export function parseBlobRef(url: string): string | null {
  return BLOB_REF.exec(url)?.[1] ?? null;
}

// 렌더 결과를 저장해 두므로(ADR 0020) 그림 주소는 강좌·역할마다 다른 값을 HTML에 박을 수 없다. 저장하는 HTML에는 자리표시자를 쓰고 응답 때 주소로 치환한다.
// 정화된 HTML에서 사용자 글의 `<`는 `&lt;`로, 속성 값의 `"`는 `&#x22;`로 나가므로 `<img src="/blob-ref/…"`는 이미지 변환기가 만든 요소에서만 나온다.
const PLACEHOLDER_PREFIX = "/blob-ref/";
const PLACEHOLDER_IMG = new RegExp(`<img src="${PLACEHOLDER_PREFIX}(${UUID_LOWER})"`, "g");

/** 저장하는 HTML의 그림 자리표시자(src 값). 상대 경로라 sanitize를 통과한다. */
export const imagePlaceholder = (blobId: string) => `${PLACEHOLDER_PREFIX}${blobId}`;

/** 저장해 둔 HTML의 그림 자리표시자를 이 응답의 그림 주소로 바꾼다(문자열 한 번 훑기). */
export function fillImageUrls(html: string, urlOf: (blobId: string) => string): string {
  return html.replace(PLACEHOLDER_IMG, (_match, blobId: string) => `<img src="${urlOf(blobId)}"`);
}

/** `blob:<id>`의 id를 이 문항 화면에서 열 주소(`/`로 시작하는 이 사이트의 경로. 다른 모양은 정화가 지운다)로 바꾼다. 허용하지 않는 그림(그 문항이 참조하지 않는 blob 등)이면 null → 이미지를 지운다. */
export type ImageResolver = (blobId: string) => string | null;

// ---- 트리 순회 (mdast·hast 공용) ----
type TreeNode = { type: string; children?: TreeNode[]; [key: string]: unknown };

function walk(node: TreeNode, visit: (node: TreeNode, parent: TreeNode | null) => void, parent: TreeNode | null = null): void {
  visit(node, parent);
  for (const child of [...(node.children ?? [])]) walk(child, visit, node);
}

// ---- remark 단계 ----

/**
 * 표와 취소선만 켠다. 각주·태스크 목록·자동 링크는 켜지 않는다(remark-gfm은 하나씩 끌 수 없어 해당 확장만 직접 붙인다).
 * 취소선은 `~~`만(singleTilde: false): 한글 글에서 `3~5개`처럼 물결표를 범위로 쓰므로 `~` 하나로 취소선이 생기면 안 된다.
 * 원시 HTML 구문(htmlFlow·htmlText)은 끈다: 태그처럼 보이는 글자는 구문이 아니라 일반 글자가 되어 이스케이프되어 나가고, `a<b and c>d`도 사라지지 않는다.
 */
function remarkProblemSyntax(this: Processor) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(gfmTable(), gfmStrikethrough({ singleTilde: false }), { disable: { null: ["htmlFlow", "htmlText"] } });
  (data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown(), gfmStrikethroughFromMarkdown());
}

/**
 * 제목은 h2부터(허용 목록에 h1이 없다). 수식 하나가 MATH_MAX_CHARS자를 넘으면 수식으로 그리지 않고 원문을 코드로 보여 준다.
 * ```math 펜스도 수식이다(rehype-katex가 class language-math로 알아본다): 언어 표시를 지워 일반 코드 블록으로 만든다.
 * 필드 전체의 수식 합계 상한은 findViolation이 파서 직후에 본다.
 */
function remarkLimits() {
  return (tree: TreeNode) => {
    walk(tree, (node) => {
      if (node.type === "heading" && typeof node.depth === "number" && node.depth < 2) node.depth = 2;
      if ((node.type === "math" || node.type === "inlineMath") && chars(node.value) > MATH_MAX_CHARS) {
        node.type = node.type === "math" ? "code" : "inlineCode";
        delete node.meta;
        delete node.data;
      }
      if (node.type === "code" && node.lang === "math" && chars(node.value) > MATH_MAX_CHARS) node.lang = null;
    });
  };
}

// ---- rehype 단계 ----

/** blob 이미지를 이 사이트의 주소로 바꾼다. `blob:`이 아닌 img(https·data·스킴 없는 `//host/x.png`)와 허용되지 않은 blob은 지운다. */
function rehypeBlobImages(options: { resolve: ImageResolver }) {
  return (tree: HastRoot) => {
    const removals: [TreeNode, TreeNode][] = [];
    walk(tree as unknown as TreeNode, (node, parent) => {
      if (node.type !== "element" || node.tagName !== "img" || !parent) return;
      const properties = node.properties as Record<string, unknown>;
      const id = typeof properties.src === "string" ? parseBlobRef(properties.src) : null;
      const url = id ? options.resolve(id) : null;
      if (url === null) {
        removals.push([node, parent]);
        return;
      }
      node.properties = { src: url, alt: typeof properties.alt === "string" ? properties.alt : "" };
    });
    for (const [node, parent] of removals) parent.children = parent.children!.filter((child) => child !== node);
  };
}

/**
 * img src로 남는 모양: 이 사이트의 `/`로 시작하는 경로뿐이다(#89). 스킴(`https:`·`data:`·`javascript:`)과 `//host`는 걸리고,
 * 브라우저가 `\`를 `/`로 읽고 탭·줄바꿈을 지우므로 `\`·공백·제어 문자도 받지 않는다(`/\host`, `/<탭>/host`).
 * protocols로는 못 막는다: hast-util-sanitize는 빈 목록을 "제한 없음"으로 보고, 목록이 있어도 스킴 없는 `//host`는 통과시킨다.
 */
const SITE_PATH = /^\/(?!\/)[^\\\u0000-\u0020]*$/;

/** 시험이 정화 단계만 따로 돌려 보려고 내보낸다. */
export const SANITIZE_SCHEMA: SanitizeOptions = {
  tagNames: ["p", "br", "hr", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "a", "img"],
  attributes: {
    a: ["href"],
    img: [["src", SITE_PATH], "alt"],
    th: [["align", "left", "right", "center"]],
    td: [["align", "left", "right", "center"]],
    // remark-math가 수식 자리에 만드는 class만 남긴다(rehype-katex가 이것으로 수식 요소를 찾는다). 코드 블록의 language-* class는 지운다.
    code: [["className", "language-math", "math-inline", "math-display"]],
  },
  protocols: { href: ["http", "https"] },
  strip: ["script", "style"],
  clobber: [],
  clobberPrefix: "",
};

/**
 * sanitize 뒤 마무리. 링크는 http·https 절대 주소만 남기고 새 창·noopener로 연다(그 밖의 상대 경로·`//host`·mailto 등은 글자만 남긴다).
 * 코드 블록의 language-* class는 sanitize가 비워 `class=""`로 남으므로 속성째 뺀다.
 */
function rehypeFinish() {
  return (tree: HastRoot) => {
    const unwrap: [TreeNode, TreeNode][] = [];
    walk(tree as unknown as TreeNode, (node, parent) => {
      if (node.type !== "element" || !parent) return;
      const properties = node.properties as Record<string, unknown>;
      if (node.tagName === "code" && Array.isArray(properties.className) && properties.className.length === 0) delete properties.className;
      if (node.tagName !== "a") return;
      if (typeof properties.href === "string" && /^https?:\/\//i.test(properties.href)) {
        node.properties = { href: properties.href, rel: ["noopener", "noreferrer"], target: "_blank" };
      } else unwrap.push([node, parent]);
    });
    for (const [node, parent] of unwrap) parent.children = parent.children!.flatMap((child) => (child === node ? (node.children ?? []) : [child]));
  };
}

// KaTeX 옵션: trust false(\href·\includegraphics 등 위험 명령 거부), strict ignore, 오류는 던지지 않고 원문을 빨간 글씨로, 매크로 확장·크기 제한.
// maxExpand는 재귀 확장만 끊을 뿐 펼친 결과의 길이는 막지 못한다. 길이를 막는 것은 매크로 정의 금지(findViolation)와 수식 글자 수 상한이고, 이 값은 보조 장치다.
const KATEX_OPTIONS = { throwOnError: false, strict: "ignore", trust: false, maxExpand: 100, maxSize: 20 } as const;

function createProcessor(resolve: ImageResolver) {
  return unified()
    .use(remarkParse)
    .use(remarkProblemSyntax)
    .use(remarkMath)
    .use(remarkLimits)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeBlobImages, { resolve })
    .use(rehypeSanitize, SANITIZE_SCHEMA)
    .use(rehypeFinish)
    .use(rehypeKatex, KATEX_OPTIONS)
    .use(rehypeStringify);
}

// ---- 비용 상한 ----
// 저장은 파싱만 하므로(그림 참조 계산) 파서가 받아 주는 입력이 렌더에서 서버를 죽일 수 있다: 열 2,500개 표는 모든 행이 열 수만큼 채워져 힙이 터지고,
// 인용 4,000단계는 트리 순회가 스택을 넘기고, 큰 수식은 KaTeX가 오래 걸린다. 그래서 파싱한 트리를 한 번 재서(반복문, 재귀 없음) 상한을 넘으면
// 저장을 400으로 거부하고, 렌더도 같은 검사를 다시 해 넘는 글은 렌더하지 않고 원문을 이스케이프해 보여 준다(저장 경로를 거치지 않은 글도 서버를 죽이지 못한다).
export const MARKDOWN_LIMITS = {
  /** 트리 중첩(인용·목록·강조 …) 단계 */
  maxDepth: 32,
  maxTableColumns: 20,
  /** 필드 안 모든 표의 셀 수(행 × 열) 합 */
  maxTableCells: 2_000,
  /** 필드 안 모든 수식(인라인·디스플레이·```math 펜스)의 글자 수 합 */
  maxMathChars: 3_000,
  // 아래 둘은 **파서를 부르기 전에** 줄 단위로 센다(precheckLines). remark-parse(micromark)는 인용·목록 같은 컨테이너가 수천 개면 비선형으로 느려져
  // (5만 자의 인용 5,500개가 2~7초) 파싱한 뒤에 세면 이미 늦다. 값은 측정해 정했다(ADR 0018 이력 #49).
  /** 전체 줄 수. 줄바꿈은 `\n`, `\r\n`, `\r` 모두 줄 끝이다(micromark와 같다). */
  maxLines: 2_000,
  /** 줄 앞부분의 컨테이너 표지를 **줄마다 모두 세어 합한** 수: 인용(`>`), 목록 표지(`-` `*` `+` `1.` `1)`), 코드 펜스, 표 구분선. 한 줄의 중첩(`> - ` × 30)도 표지 수만큼 센다. */
  maxContainerMarkers: 2000,
} as const;

export type MarkdownViolation = {
  code: "markdown_too_deep" | "markdown_table_too_large" | "markdown_math_too_long" | "markdown_math_macro" | "markdown_too_many_blocks";
  /** 필드 이름 앞에 붙여 교사에게 보여 줄 안내 */
  message: string;
};

/**
 * KaTeX가 매크로를 정의·재정의하는 명령. 정의가 있으면 2,000자 입력이 수십 MB 출력으로 펼쳐질 수 있어(글자 수 상한은 입력만 잰다) 수식에서는 쓸 수 없다.
 * \csname은 `\csname def\endcsname`으로 \def를 만들 수 있어 함께 막는다. 이름이 @로 시작하는 명령은 KaTeX 내부 매크로(\@newcommand 등)라 모두 막는다.
 */
const MACRO_DEFINING_COMMANDS = new Set(["def", "gdef", "edef", "xdef", "let", "futurelet", "newcommand", "renewcommand", "providecommand", "global", "csname", "endcsname"]);

// KaTeX의 낱말 나누기와 같은 규칙이다: %는 줄 끝까지 주석, 백슬래시 + [a-zA-Z@]+는 제어 낱말(가장 긴 글자열), 백슬래시 + 한 글자는 제어 기호(`\\` `\%` `\ ` …).
// 그래서 주석 안의 \def, `\ def`(제어 공백 + 글자), `\\def`(줄바꿈 + 글자), `\%def`는 정의가 아니고 `\def%주석` `\def \a`처럼 낱말 사이에 끼운 것은 정의다.
const TEX_TOKEN = /%[^\n]*\n?|\\[a-zA-Z@]+|\\[^]|[^\\%]+/gu;

function definesMacro(math: string): boolean {
  for (const [token] of math.matchAll(TEX_TOKEN)) {
    if (token.length < 2 || token[0] !== "\\") continue;
    const name = token.slice(1);
    if (name.startsWith("@") || MACRO_DEFINING_COMMANDS.has(name)) return true;
  }
  return false;
}

const chars = (value: unknown) => (typeof value === "string" ? [...value].length : 0);

const tooDeep = (): MarkdownViolation => ({ code: "markdown_too_deep", message: `인용·목록 등의 중첩이 ${MARKDOWN_LIMITS.maxDepth}단계를 넘습니다. 중첩을 줄여 주세요.` });

/** 파싱한 마크다운 트리의 비용 상한 검사. 넘으면 위반 하나를 돌려준다. 재귀하지 않으므로 깊은 트리에서도 스택이 넘지 않는다. */
function findViolation(root: TreeNode): MarkdownViolation | null {
  let tableCells = 0;
  let mathChars = 0;
  const stack: [TreeNode, number][] = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (depth > MARKDOWN_LIMITS.maxDepth) {
      return tooDeep();
    }
    if (node.type === "table") {
      const rows = node.children ?? [];
      const columns = Math.max(Array.isArray(node.align) ? node.align.length : 0, ...rows.map((row) => row.children?.length ?? 0));
      tableCells += rows.length * columns; // 렌더는 모든 행을 열 수만큼 채운다
      if (columns > MARKDOWN_LIMITS.maxTableColumns || tableCells > MARKDOWN_LIMITS.maxTableCells) {
        return {
          code: "markdown_table_too_large",
          message: `표는 열 ${MARKDOWN_LIMITS.maxTableColumns}개, 칸 전체 ${formatNumber(MARKDOWN_LIMITS.maxTableCells, "en-US")}개 이하여야 합니다.`,
        };
      }
    }
    if (node.type === "math" || node.type === "inlineMath" || (node.type === "code" && node.lang === "math")) {
      if (typeof node.value === "string" && definesMacro(node.value)) return { code: "markdown_math_macro", message: "수식에서 매크로 정의는 쓸 수 없습니다." };
      mathChars += chars(node.value);
      if (mathChars > MARKDOWN_LIMITS.maxMathChars) {
        return { code: "markdown_math_too_long", message: `수식은 한 필드에 모두 ${formatNumber(MARKDOWN_LIMITS.maxMathChars, "en-US")}자 이하여야 합니다.` };
      }
    }
    for (const child of node.children ?? []) stack.push([child, depth + 1]);
  }
  return null;
}

const TABLE_DELIMITER = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/**
 * 한 줄([start, end), 줄바꿈 제외) 앞부분의 컨테이너 표지 수: 앞 공백을 건너뛰며 `>`·목록 표지를 차례로 세고(`> - ` 같은 중첩은 둘), 코드 펜스나 표 구분선이면 하나를 더하고 끝낸다.
 * 앞 들여쓰기가 코드 블록인지는 따지지 않는다(넉넉히 센다). 표지 뒤가 공백·줄 끝이 아니면(`-하이픈`, `*강조*`, `1.5`) 표지가 아니다.
 */
function leadingMarkers(source: string, start: number, end: number): number {
  const blankAt = (index: number) => index >= end || source[index] === " " || source[index] === "\t";
  let count = 0;
  let i = start;
  for (;;) {
    while (i < end && (source[i] === " " || source[i] === "\t")) i++;
    if (i >= end) return count;
    const c = source[i];
    if (c === ">") {
      count++;
      i++;
    } else if ((c === "-" || c === "*" || c === "+") && blankAt(i + 1)) {
      count++;
      i++;
    } else if (c >= "0" && c <= "9") {
      let j = i;
      while (j < end && source[j] >= "0" && source[j] <= "9" && j - i < 9) j++;
      if ((source[j] !== "." && source[j] !== ")") || j >= end || !blankAt(j + 1)) return count;
      count++;
      i = j + 1;
    } else if ((c === "`" || c === "~") && i + 2 < end && source[i + 1] === c && source[i + 2] === c) {
      return count + 1;
    } else {
      const rest = source.slice(i, end);
      return rest.includes("|") && TABLE_DELIMITER.test(rest) ? count + 1 : count;
    }
  }
}

/**
 * 파서를 부르기 전의 줄 단위 사전 검사: 전체 줄 수와 컨테이너 표지 합계의 상한. 넘으면 위반을 돌려주고 호출한 쪽은 파서를 부르지 않는다.
 * 한 번 훑는 선형 검사라 입력이 커도 싸다(상한을 넘는 즉시 멈춘다). 줄 끝은 `\n`·`\r\n`·`\r` 모두다: micromark가 `\r` 단독도 줄 끝으로 보므로 `\n`만 세면 `\r` 줄바꿈이 검사를 피한다.
 * 줄 하나의 표지가 깊이 상한을 넘는 것도 여기서 거른다(markdown_too_deep). 줄 사이에 걸친 깊이는 파싱 뒤 findViolation이 본다.
 */
export function precheckLines(source: string): MarkdownViolation | null {
  let lines = 0;
  let markers = 0;
  let start = 0;
  for (;;) {
    let end = start;
    while (end < source.length && source[end] !== "\n" && source[end] !== "\r") end++;
    if (start === source.length && lines > 0) return null; // 마지막 줄바꿈 뒤의 빈 조각은 줄이 아니다
    if (++lines > MARKDOWN_LIMITS.maxLines) {
      return { code: "markdown_too_many_blocks", message: `글이 ${formatNumber(MARKDOWN_LIMITS.maxLines, "en-US")}줄을 넘습니다. 줄 수를 줄이거나 나누어 주세요.` };
    }
    const here = leadingMarkers(source, start, end);
    // 한 줄에 표지가 maxDepth개를 넘으면 그 줄 하나로 중첩이 maxDepth단계를 넘으므로(인용 1단계, 목록은 목록+항목 2단계) 파싱 뒤에도 markdown_too_deep다.
    // 깊이 검사는 파싱 뒤라 `- ` × 2,000 한 줄이 파서에서 2초 넘게 걸렸다. 같은 결과를 파서 없이 내 준다.
    if (here > MARKDOWN_LIMITS.maxDepth) return tooDeep();
    markers += here;
    if (markers > MARKDOWN_LIMITS.maxContainerMarkers) {
      return { code: "markdown_too_many_blocks", message: `인용·목록·표·코드 블록의 표지가 모두 ${formatNumber(MARKDOWN_LIMITS.maxContainerMarkers, "en-US")}개를 넘습니다. 줄이거나 중첩을 풀어 주세요.` };
    }
    if (end >= source.length) return null;
    start = source[end] === "\r" && source[end + 1] === "\n" ? end + 2 : end + 1;
  }
}

/** 마크다운 입력의 줄바꿈을 `\n`으로 통일한다. 저장 전에 모든 입력 경로가 쓴다(`\r`이 줄·컨테이너 검사와 렌더에서 다르게 읽히지 않게). */
export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function parseMarkdown(source: string): TreeNode {
  return unified().use(remarkParse).use(remarkProblemSyntax).use(remarkMath).parse(source) as unknown as TreeNode;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`);

/** 렌더하지 않고 원문을 그대로(이스케이프해서) 보여 주는 자리. 한 문항의 실패가 단원 전체의 실패가 되지 않게 한다. */
export const escapedSource = (source: string) => `<pre><code>${escapeHtml(source)}</code></pre>`;

/**
 * 마크다운을 정화된 HTML 문자열로. 수식 오류·허용 밖 요소는 던지지 않고 원문 표시·제거로 처리한다.
 * 비용 상한을 넘거나 렌더 중에 오류가 나면 던지지 않고 원문을 이스케이프해 돌려준다(오류는 서버 로그에만 남긴다).
 */
export async function renderMarkdown(source: string, resolve: ImageResolver): Promise<string> {
  if (precheckLines(source)) return escapedSource(source); // 파서를 부르기 전에 거른다
  try {
    const processor = createProcessor(resolve);
    const tree = processor.parse(source) as unknown as TreeNode;
    if (findViolation(tree)) return escapedSource(source);
    return processor.stringify((await processor.run(tree as never)) as HastRoot);
  } catch (error) {
    console.error("마크다운 렌더 실패: 원문을 그대로 보여 줍니다.", error);
    return escapedSource(source);
  }
}

/**
 * 저장 때 쓰는 검사. 비용 상한을 넘으면 위반을, 아니면 마크다운이 참조하는 그림(`![설명](blob:<id>)`)의 blob id를 돌려준다.
 * 참조는 렌더러가 이미지로 그리는 것과 **같은 해석**(remark-rehype 뒤 hast의 img)에서 뽑는다: 코드·수식·일반 글자 안의 blob:은 참조가 아니고,
 * 쓰이지 않은 정의·링크 전용 정의·같은 이름의 두 번째 정의(첫 정의가 이긴다)는 참조가 아니다.
 */
export function inspectMarkdown(source: string): { violation: MarkdownViolation; refs: [] } | { violation: null; refs: string[] } {
  const tooBig = precheckLines(source); // 파서를 부르기 전에 거른다
  if (tooBig) return { violation: tooBig, refs: [] };
  let tree: TreeNode;
  try {
    tree = parseMarkdown(source);
  } catch {
    return { violation: { code: "markdown_too_deep", message: "글이 너무 복잡해 읽을 수 없습니다. 중첩을 줄여 주세요." }, refs: [] };
  }
  const violation = findViolation(tree);
  if (violation) return { violation, refs: [] };
  const hast = unified().use(remarkRehype).runSync(tree as never) as unknown as TreeNode;
  const ids = new Set<string>();
  walk(hast, (node) => {
    if (node.type !== "element" || node.tagName !== "img") return;
    const src = (node.properties as Record<string, unknown>).src;
    const id = typeof src === "string" ? parseBlobRef(src) : null;
    if (id) ids.add(id);
  });
  return { violation: null, refs: [...ids] };
}
