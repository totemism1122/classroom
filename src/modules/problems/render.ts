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

// 마크다운 렌더러(ADR 0018 7절). 서버에서 렌더하고 정화한 HTML만 클라이언트에 준다.
// 파이프라인: remark-parse(+표·취소선, 원시 HTML 구문 끔) → remark-math → remark-rehype → blob 그림 변환 → rehype-sanitize(허용 목록)
//            → 마무리(링크·빈 class) → rehype-katex → rehype-stringify. sanitize가 KaTeX보다 앞이라 KaTeX가 만드는 마크업(class·style·svg)은 허용 목록에 없어도 된다.
// 정화는 트리(AST) 기준이다. 정규식으로 HTML을 치환하는 곳은 없다.

export const MATERIAL_BODY_MAX_CHARS = 50_000;
export const PROBLEM_FIELD_MAX_CHARS = 20_000;
/** 수식 하나의 길이 상한. 넘으면 수식으로 그리지 않고 원문을 코드로 보여 준다. */
export const MATH_MAX_CHARS = 2_000;

const UUID_LOWER = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const BLOB_REF = new RegExp(`^blob:(${UUID_LOWER})$`);

/** `blob:<id>` 참조에서 id를 뽑는다. 스킴이 다르거나 id가 소문자 uuid가 아니면 null. */
export function parseBlobRef(url: string): string | null {
  return BLOB_REF.exec(url)?.[1] ?? null;
}

/** `blob:<id>`의 id를 이 문항 화면에서 열 주소로 바꾼다. 허용하지 않는 그림(그 문항이 참조하지 않는 blob 등)이면 null → 이미지를 지운다. */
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

/** 제목은 h2부터(허용 목록에 h1이 없다), 너무 긴 수식은 원문을 코드로 보여 준다. */
function remarkLimits() {
  return (tree: TreeNode) => {
    walk(tree, (node) => {
      if (node.type === "heading" && typeof node.depth === "number" && node.depth < 2) node.depth = 2;
      if ((node.type === "math" || node.type === "inlineMath") && typeof node.value === "string" && [...node.value].length > MATH_MAX_CHARS) {
        node.type = node.type === "math" ? "code" : "inlineCode";
        delete node.meta;
        delete node.data;
      }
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

const SANITIZE_SCHEMA: SanitizeOptions = {
  tagNames: ["p", "br", "hr", "strong", "em", "del", "code", "pre", "blockquote", "ul", "ol", "li", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td", "a", "img"],
  attributes: {
    a: ["href"],
    img: ["src", "alt"],
    th: [["align", "left", "right", "center"]],
    td: [["align", "left", "right", "center"]],
    // remark-math가 수식 자리에 만드는 class만 남긴다(rehype-katex가 이것으로 수식 요소를 찾는다). 코드 블록의 language-* class는 지운다.
    code: [["className", "language-math", "math-inline", "math-display"]],
  },
  protocols: { href: ["http", "https"], src: [] },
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
const KATEX_OPTIONS = { throwOnError: false, strict: "ignore", trust: false, maxExpand: 1000, maxSize: 20 } as const;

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

/** 마크다운을 정화된 HTML 문자열로. 수식 오류·허용 밖 요소는 던지지 않고 원문 표시·제거로 처리한다. */
export async function renderMarkdown(source: string, resolve: ImageResolver): Promise<string> {
  return String(await createProcessor(resolve).process(source));
}

/**
 * 마크다운이 참조하는 그림(`![설명](blob:<id>)`)의 blob id. 문항 저장 때 problem_images를 다시 계산하는 데 쓴다.
 * 렌더러와 같은 파서로 읽으므로 코드·수식 안에 적은 글자는 참조가 아니고, 렌더되지 않는 참조는 저장되지 않는다.
 * `![설명][ref]` 꼴은 정의(`[ref]: blob:<id>`)의 주소를 본다.
 */
export function extractBlobRefs(source: string): string[] {
  const tree = unified().use(remarkParse).use(remarkProblemSyntax).use(remarkMath).parse(source) as unknown as TreeNode;
  const ids = new Set<string>();
  walk(tree, (node) => {
    if ((node.type === "image" || node.type === "definition") && typeof node.url === "string") {
      const id = parseBlobRef(node.url);
      if (id) ids.add(id);
    }
  });
  return [...ids];
}
