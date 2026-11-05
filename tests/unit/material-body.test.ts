import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { MAX_BODY_LENGTH } from "@/modules/materials/limits";
import { assertValidMaterialBody, renderMaterialBody } from "@/modules/materials/body";
import { MARKDOWN_LIMITS, MATERIAL_BODY_MAX_CHARS, renderMarkdown } from "@/modules/problems/render";

// 자료 본문의 렌더·검사(이슈 #49, ADR 0018 7절). 문항과 같은 렌더러·같은 비용 상한을 쓰고, 자료에서는 그림을 쓸 수 없다.
const UUID = "0b7e1a52-8f6c-4d0e-9a53-2f1c3d4e5f60";

const violationOf = (body: string) => {
  try {
    assertValidMaterialBody(body);
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
    return error as HttpError;
  }
  return null;
};

describe("본문 길이 상한", () => {
  it("교사 화면·API의 상한(limits)과 렌더러의 자료 본문 상한이 같다", () => {
    expect(MAX_BODY_LENGTH).toBe(MATERIAL_BODY_MAX_CHARS);
  });
});

describe("renderMaterialBody: 그림은 모두 지운다", () => {
  const cases: [string, string][] = [
    ["blob 참조", `![그림](blob:${UUID})`],
    ["https 외부 그림", "![추적](https://evil.example/pixel.png)"],
    ["http 외부 그림", "![추적](http://evil.example/pixel.png)"],
    ["data 그림", "![d](data:image/png;base64,AAAA)"],
    ["스킴 없는 외부 주소", "![x](//evil.example/x.png)"],
    ["상대 경로", "![x](/api/admin/files/abc)"],
    ["javascript 주소", "![x](javascript:alert(1))"],
    ["참조형 그림", `![x][r]\n\n[r]: blob:${UUID}`],
    ["제목이 붙은 그림", `![x](blob:${UUID} "제목")`],
    ["링크 안의 그림", `[![x](blob:${UUID})](https://example.com)`],
    ["표 안의 그림", `| a |\n| - |\n| ![x](blob:${UUID}) |`],
  ];

  it.each(cases)("%s", async (_name, body) => {
    const html = await renderMaterialBody(`앞 ${body}\n\n뒤`);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toContain("blob:");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("data:");
    expect(html).toContain("앞");
  });

  it("같은 본문을 문항 렌더러에 그림 해석기를 주면 그림이 남는다 (자료만 그림을 막는다)", async () => {
    const body = `![그림](blob:${UUID})`;
    expect(await renderMarkdown(body, (id) => `/api/x/${id}`)).toContain(`<img src="/api/x/${UUID}"`);
    expect(await renderMaterialBody(body)).not.toContain("<img");
  });
});

describe("renderMaterialBody: 정화", () => {
  it("원시 HTML·스크립트·이벤트 속성은 글자로 이스케이프되거나 사라진다", async () => {
    const html = await renderMaterialBody(`<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<iframe src="https://evil.example"></iframe>\n\n<a href="javascript:alert(1)" onclick="x()">링크</a>`);
    // 만들어진 태그는 문단(p)뿐이다. 태그처럼 보이던 글자는 이스케이프된 글자로 남는다.
    const tags = html.match(/<\/?[a-z][^>]*>/gi) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.every((tag) => tag === "<p>" || tag === "</p>")).toBe(true);
    expect(html).toContain("&#x3C;script>");
  });

  it("링크는 http·https만 남기고 새 창·noopener로 열린다", async () => {
    const html = await renderMaterialBody("[누리집](https://example.com/a?b=1) [위험](javascript:alert(1)) [메일](mailto:a@b.c) [상대](/x) [프로토콜 없음](//evil.example/x)");
    expect(html).toContain('<a href="https://example.com/a?b=1" rel="noopener noreferrer" target="_blank">누리집</a>');
    expect(html).not.toMatch(/javascript:|mailto:|href="\/|evil\.example/);
    expect(html).toContain("위험");
  });

  it("마크다운 기본 서식·표·수식은 렌더된다", async () => {
    const html = await renderMaterialBody("## 안내\n\n**굵게** ~~취소~~\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n수식 $x^2$ 입니다.");
    expect(html).toContain("<h2>안내</h2>");
    expect(html).toContain("<strong>굵게</strong>");
    expect(html).toContain("<del>취소</del>");
    expect(html).toContain("<table>");
    expect(html).toContain('class="katex"');
  });

  it("h1은 h2로 낮춘다", async () => {
    expect(await renderMaterialBody("# 큰 제목")).toContain("<h2>큰 제목</h2>");
  });
});

describe("assertValidMaterialBody: 저장 때 비용 상한 (문항과 같은 상한과 같은 code)", () => {
  it("정상 본문은 통과한다", () => {
    expect(violationOf("## 안내\n\n본문 $x^2$\n\n| a | b |\n| - | - |\n| 1 | 2 |")).toBeNull();
    expect(violationOf("")).toBeNull();
  });

  it("중첩이 상한을 넘으면 400 markdown_too_deep", () => {
    const error = violationOf(`${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}깊다`);
    expect(error?.code).toBe("markdown_too_deep");
    expect(error?.message).toMatch(/^본문: /);
  });

  it("표가 열·칸 상한을 넘으면 400 markdown_table_too_large", () => {
    const wide = `|${" a |".repeat(MARKDOWN_LIMITS.maxTableColumns + 1)}\n|${" - |".repeat(MARKDOWN_LIMITS.maxTableColumns + 1)}\n`;
    expect(violationOf(wide)?.code).toBe("markdown_table_too_large");
    const rows = "| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(MARKDOWN_LIMITS.maxTableCells / 2 + 1);
    expect(violationOf(rows)?.code).toBe("markdown_table_too_large");
  });

  it("수식 글자 합계가 상한을 넘으면 400 markdown_math_too_long", () => {
    const body = Array.from({ length: 4 }, () => `$$${"x+".repeat(MARKDOWN_LIMITS.maxMathChars / 4)}1$$`).join("\n\n");
    expect(violationOf(body)?.code).toBe("markdown_math_too_long");
  });

  it("수식의 매크로 정의는 400 markdown_math_macro", () => {
    expect(violationOf("$\\def\\a{x+x}\\a\\a$")?.code).toBe("markdown_math_macro");
    expect(violationOf("$$\\newcommand{\\a}{x}\\a$$")?.code).toBe("markdown_math_macro");
  });
});

describe("renderMaterialBody: 상한을 넘는 본문(저장 경로를 거치지 않은 값)은 원문을 이스케이프해 보여 준다", () => {
  it("중첩이 깊은 인용·큰 표·수식 합계 초과·매크로 정의", async () => {
    for (const body of [
      `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}<b>깊다</b>`,
      "| a | b |\n| - | - |\n" + "| <i>1</i> | 2 |\n".repeat(MARKDOWN_LIMITS.maxTableCells),
      `$$\\def\\a{x}\\a$$ <u>x</u>`,
    ]) {
      const html = await renderMaterialBody(body);
      expect(html.startsWith("<pre><code>")).toBe(true);
      expect(html).not.toMatch(/<b>|<i>|<u>|<table|katex/);
    }
  });
});

// 렌더 비용 고정: 본문 최대 길이(5만 자)에서 서버가 한 요청에 쓰는 시간. 한도는 느린 CI에서도 안 깨지게 넉넉히 잡되, 상한 없는 입력이 몇 초씩 걸리는 일을 막는다.
// 컨테이너가 많은 최악 입력은 부하에 따라 2~7초 걸려 vitest 기본 시험 제한(5초)보다 길 수 있으므로 이 묶음만 제한을 늘린다.
describe("렌더 비용: 5만 자 본문", { timeout: 40_000 }, () => {
  const BUDGET_MS = 4_000;
  const timed = async (body: string) => {
    const started = performance.now();
    const html = await renderMaterialBody(body);
    return { html, ms: performance.now() - started };
  };
  const exactly = (body: string) => body.slice(0, MATERIAL_BODY_MAX_CHARS);

  it("서식이 섞인 평범한 글 5만 자", async () => {
    const paragraph = "**굵은 글**과 *기울임*, [링크](https://example.com/page?x=1), `코드`가 섞인 한 문단입니다. 학습 목표를 확인하고 문제를 풀어 봅시다.\n\n";
    const body = exactly(paragraph.repeat(Math.ceil(MATERIAL_BODY_MAX_CHARS / paragraph.length)));
    expect([...body].length).toBe(MATERIAL_BODY_MAX_CHARS);
    expect(violationOf(body)).toBeNull();
    const { html, ms } = await timed(body);
    expect(html).toContain("<strong>굵은 글</strong>");
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  // 컨테이너(인용·목록)가 수천 개인 글은 remark-parse(micromark)가 컨테이너 수에 비선형으로 느려진다: 인용 2,500개가 개발 PC에서 2~3초(문단·제목만이면 0.2~0.5초).
  // 렌더러의 상한(깊이·표·수식)은 컨테이너 개수를 세지 않으므로 이 값이 5만 자 본문의 실제 최악이다. 한도는 부하가 있는 CI에서도 안 깨지게 넉넉히 잡는다.
  it("컨테이너가 가장 많은 5만 자(인용 2,500개): 개발 PC 2~3초, 한도 15초", async () => {
    const body = exactly("> 인용문입니다.\n\n".repeat(MATERIAL_BODY_MAX_CHARS));
    expect(violationOf(body)).toBeNull();
    const { html, ms } = await timed(body);
    expect(html).toContain("<blockquote>");
    expect(ms).toBeLessThan(15_000);
  });

  it("제목·목록·인용·번호 목록이 섞인 5만 자", async () => {
    const block = "## 제목\n\n- 항목 하나\n- 항목 둘\n  - 중첩 항목\n\n> 인용문입니다.\n\n1. 순서 하나\n2. 순서 둘\n\n";
    const body = exactly(block.repeat(Math.ceil(MATERIAL_BODY_MAX_CHARS / block.length)));
    expect(violationOf(body)).toBeNull();
    const { html, ms } = await timed(body);
    expect(html).toContain("<blockquote>");
    expect(ms).toBeLessThan(10_000);
  });

  it("상한 안에서 가장 비싼 글: 표 칸 2,000개 + 수식 3,000자 + 중첩 32단계 + 5만 자 채움", async () => {
    const table = `| ${Array.from({ length: MARKDOWN_LIMITS.maxTableColumns }, (_, i) => `c${i}`).join(" | ")} |\n| ${Array.from({ length: MARKDOWN_LIMITS.maxTableColumns }, () => "-").join(" | ")} |\n` +
      `| ${Array.from({ length: MARKDOWN_LIMITS.maxTableColumns }, (_, i) => `*${i}*`).join(" | ")} |\n`.repeat(MARKDOWN_LIMITS.maxTableCells / MARKDOWN_LIMITS.maxTableColumns - 1);
    const mathEach = MARKDOWN_LIMITS.maxMathChars / 3 - 5;
    const maths = Array.from({ length: 3 }, () => `$$\\frac{${"a+".repeat(mathEach / 2 - 6)}1}{b}$$`).join("\n\n");
    const nested = `${"> ".repeat(MARKDOWN_LIMITS.maxDepth - 2)}깊은 인용`;
    const head = `${table}\n${maths}\n\n${nested}\n\n`;
    const filler = "채우는 글입니다. ".repeat(MATERIAL_BODY_MAX_CHARS);
    const body = exactly(head + filler);
    expect(violationOf(body), "상한 안의 본문이어야 한다").toBeNull();
    const { html, ms } = await timed(body);
    expect(html).toContain("<table>");
    expect(html).toContain('class="katex');
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("상한을 넘는 글은 렌더 전에 걸러져 빠르게 원문 표시로 끝난다", async () => {
    const body = exactly("| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(MATERIAL_BODY_MAX_CHARS));
    expect(violationOf(body)?.code).toBe("markdown_table_too_large");
    const { html, ms } = await timed(body);
    expect(html.startsWith("<pre><code>")).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});
