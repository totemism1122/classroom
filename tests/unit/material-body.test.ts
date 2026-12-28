import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { MAX_BODY_LENGTH } from "@/modules/materials/limits";
import { analyzeMaterialBody } from "@/modules/materials/body";
import { parseMaterialCreate, parseMaterialPatch } from "@/modules/materials/input";
import { markdownField } from "@/modules/problems/input";
import { inspectMarkdown, MARKDOWN_LIMITS, MATERIAL_BODY_MAX_CHARS, precheckLines, renderMarkdown } from "@/modules/problems/render";

// 자료 본문의 렌더·검사(이슈 #49, ADR 0018 7절). 문항과 같은 렌더러·같은 비용 상한을 쓰고, 자료에서는 그림을 쓸 수 없다.
// 이 파일은 렌더러의 **규칙**(render.ts의 순수 함수)을 같은 스레드에서 시험한다. worker 풀·시간 제한·저장 경로는 render-pool.test.ts와 tests/db가 본다(ADR 0020).
// 비용 시험은 결정적인 단언을 쓴다(위반 코드, 사전 검사가 거절했는지, 출력 모양). 벽시계 시간(ms) 단언은 CI 부하에서 간헐 실패하므로 두지 않는다: 시험이 영원히 멈추지 않게 하는
// vitest 시험 제한(수십 초)만 안전망이고, 서버에서 실제로 시간을 끊는 것은 풀의 시간 제한이다(ADR 0020 7절).
const UUID = "0b7e1a52-8f6c-4d0e-9a53-2f1c3d4e5f60";

/** 같은 스레드에서 본문을 렌더한다(자료는 그림을 쓸 수 없다). 서비스가 쓰는 것은 풀 경유의 analyzeMaterialBody다. */
const renderBody = (body: string) => renderMarkdown(body, () => null);

/** 저장 때의 비용 상한 위반(없으면 null). 서비스가 쓰는 inspectMarkdown과 같은 함수다. */
const violationOf = (body: string) => inspectMarkdown(body).violation;

describe("analyzeMaterialBody: 저장 경로는 풀을 거쳐 400과 렌더 결과를 준다", () => {
  it("정상 본문은 렌더한 HTML을 돌려주고 그림은 모두 지운다", async () => {
    const html = await analyzeMaterialBody(`## 안내\n\n**굵게** ![그림](blob:${UUID})`);
    expect(html).toContain("<h2>안내</h2>");
    expect(html).not.toContain("<img");
    expect(await analyzeMaterialBody("")).toBe("");
  });

  it("비용 상한 위반은 400이고 안내 앞에 필드 이름이 붙는다", async () => {
    const error = await analyzeMaterialBody(`${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}깊다`).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 400, code: "markdown_too_deep" });
    expect((error as HttpError).message).toMatch(/^본문: /);
  });
});

describe("본문 길이 상한", () => {
  it("교사 화면·API의 상한(limits)과 렌더러의 자료 본문 상한이 같다", () => {
    expect(MAX_BODY_LENGTH).toBe(MATERIAL_BODY_MAX_CHARS);
  });
});

describe("입력 단계의 줄바꿈 통일: 자료 본문과 문항 필드는 \\r\\n·\\r을 \\n으로 바꿔 저장한다", () => {
  it("자료 본문", () => {
    expect(parseMaterialCreate({ category: "document", title: "x", bodyMd: "가\r\n나\r다\n라\r\r마" }).bodyMd).toBe("가\n나\n다\n라\n\n마");
    expect(parseMaterialPatch({ bodyMd: "a\r\nb" }).bodyMd).toBe("a\nb");
  });

  it("문항 필드", () => {
    expect(markdownField({ bodyMd: "가\r\n나\r다" }, "bodyMd", "본문", 100, true)).toBe("가\n나\n다");
    expect(markdownField({ answerMd: "a\r\rb" }, "answerMd", "정답", 100, false)).toBe("a\n\nb");
  });

  it("길이 상한은 통일한 뒤의 글자 수로 센다", () => {
    expect(markdownField({ bodyMd: "가\r\n".repeat(50) }, "bodyMd", "본문", 100, true)).toHaveLength(100);
    expect(() => markdownField({ bodyMd: "가\r\n".repeat(51) }, "bodyMd", "본문", 100, true)).toThrow(HttpError);
  });
});

describe("자료 본문 렌더: 그림은 모두 지운다", () => {
  const cases: [string, string][] = [
    ["blob 참조", `![그림](blob:${UUID})`],
    ["https 외부 그림", "![추적](https://evil.example/pixel.png)"],
    ["http 외부 그림", "![추적](http://evil.example/pixel.png)"],
    ["CSP img-src에 열린 유튜브 썸네일 호스트", "![t](https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg)"],
    ["CSP img-src에 열린 Vimeo 썸네일 호스트", "![t](https://i.vimeocdn.com/video/452001751-d?w=640)"],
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
    const html = await renderBody(`앞 ${body}\n\n뒤`);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toContain("blob:");
    expect(html).not.toContain("evil.example");
    expect(html).not.toMatch(/ytimg|vimeocdn/);
    expect(html).not.toContain("data:");
    expect(html).toContain("앞");
  });

  it("원시 HTML img는 요소가 되지 않고 글자로 이스케이프된다 (CSP가 여는 썸네일 호스트도 마찬가지)", async () => {
    const html = await renderBody(`<img src="https://i.ytimg.com/vi/jNQXAC9IVRw/mqdefault.jpg">`);
    expect(html).not.toMatch(/<img/i);
    expect(html).toContain("&#x3C;img");
  });

  it("같은 본문을 문항 렌더러에 그림 해석기를 주면 그림이 남는다 (자료만 그림을 막는다)", async () => {
    const body = `![그림](blob:${UUID})`;
    expect(await renderMarkdown(body, (id) => `/api/x/${id}`)).toContain(`<img src="/api/x/${UUID}"`);
    expect(await renderBody(body)).not.toContain("<img");
  });
});

describe("자료 본문 렌더: 정화", () => {
  it("원시 HTML·스크립트·이벤트 속성은 글자로 이스케이프되거나 사라진다", async () => {
    const html = await renderBody(`<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<iframe src="https://evil.example"></iframe>\n\n<a href="javascript:alert(1)" onclick="x()">링크</a>`);
    // 만들어진 태그는 문단(p)뿐이다. 태그처럼 보이던 글자는 이스케이프된 글자로 남는다.
    const tags = html.match(/<\/?[a-z][^>]*>/gi) ?? [];
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.every((tag) => tag === "<p>" || tag === "</p>")).toBe(true);
    expect(html).toContain("&#x3C;script>");
  });

  it("링크는 http·https만 남기고 새 창·noopener로 열린다", async () => {
    const html = await renderBody("[누리집](https://example.com/a?b=1) [위험](javascript:alert(1)) [메일](mailto:a@b.c) [상대](/x) [프로토콜 없음](//evil.example/x)");
    expect(html).toContain('<a href="https://example.com/a?b=1" rel="noopener noreferrer" target="_blank">누리집</a>');
    expect(html).not.toMatch(/javascript:|mailto:|href="\/|evil\.example/);
    expect(html).toContain("위험");
  });

  it("마크다운 기본 서식·표·수식은 렌더된다", async () => {
    const html = await renderBody("## 안내\n\n**굵게** ~~취소~~\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n수식 $x^2$ 입니다.");
    expect(html).toContain("<h2>안내</h2>");
    expect(html).toContain("<strong>굵게</strong>");
    expect(html).toContain("<del>취소</del>");
    expect(html).toContain("<table>");
    expect(html).toContain('class="katex"');
  });

  it("h1은 h2로 낮춘다", async () => {
    expect(await renderBody("# 큰 제목")).toContain("<h2>큰 제목</h2>");
  });
});

describe("저장 때 비용 상한 (문항과 같은 상한과 같은 code)", () => {
  it("정상 본문은 통과한다", () => {
    expect(violationOf("## 안내\n\n본문 $x^2$\n\n| a | b |\n| - | - |\n| 1 | 2 |")).toBeNull();
    expect(violationOf("")).toBeNull();
  });

  it("중첩이 상한을 넘으면 400 markdown_too_deep", () => {
    expect(violationOf(`${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}깊다`)?.code).toBe("markdown_too_deep");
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

describe("자료 본문 렌더: 상한을 넘는 본문(저장 경로를 거치지 않은 값)은 원문을 이스케이프해 보여 준다", () => {
  it("중첩이 깊은 인용·큰 표·수식 합계 초과·매크로 정의", async () => {
    for (const body of [
      `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 5)}<b>깊다</b>`,
      "| a | b |\n| - | - |\n" + "| <i>1</i> | 2 |\n".repeat(MARKDOWN_LIMITS.maxTableCells),
      `$$\\def\\a{x}\\a$$ <u>x</u>`,
    ]) {
      const html = await renderBody(body);
      expect(html.startsWith("<pre><code>")).toBe(true);
      expect(html).not.toMatch(/<b>|<i>|<u>|<table|katex/);
    }
  });
});

// 렌더 비용: 본문 최대 길이(5만 자). 컨테이너(인용·목록·표·펜스) 수와 줄 수는 파서를 부르기 전에 센다(problems/render.ts의 precheckLines): 컨테이너가 수천 개인 글은 remark-parse가 비선형으로 느려져 2~7초 걸렸다.
// "파서를 부르지 않았다"는 사전 검사가 거절했고(precheckLines가 위반을 돌려줌) 렌더가 폴백을 돌려줬다는 사실로 확인한다(renderMarkdown은 사전 검사가 거절하면 파서를 만들지 않고 돌아간다).
describe("렌더 비용: 5만 자 본문", { timeout: 60_000 }, () => {
  const rendered = async (body: string) => ({ html: await renderBody(body) });
  /** 사전 검사가 거절하고 렌더가 원문 폴백으로 끝났다(파서가 돌지 않는다) */
  const expectRejectedBeforeParser = async (body: string, code: string) => {
    expect(precheckLines(body)?.code).toBe(code);
    expect(violationOf(body)?.code).toBe(code);
    expect((await renderBody(body)).startsWith("<pre><code>")).toBe(true);
  };
  const exactly = (body: string) => body.slice(0, MATERIAL_BODY_MAX_CHARS);

  it("서식이 섞인 평범한 글 5만 자", async () => {
    const paragraph = "**굵은 글**과 *기울임*, [링크](https://example.com/page?x=1), `코드`가 섞인 한 문단입니다. 학습 목표를 확인하고 문제를 풀어 봅시다.\n\n";
    const body = exactly(paragraph.repeat(Math.ceil(MATERIAL_BODY_MAX_CHARS / paragraph.length)));
    expect([...body].length).toBe(MATERIAL_BODY_MAX_CHARS);
    expect(violationOf(body)).toBeNull();
    const { html } = await rendered(body);
    expect(html).toContain("<strong>굵은 글</strong>");
  });

  it("정상적인 수업 자료(제목·목록·인용·번호 목록이 섞인 글, 컨테이너 줄 150개)는 상한에 걸리지 않고 렌더된다", async () => {
    const block = "## 제목\n\n- 항목 하나\n- 항목 둘\n  - 중첩 항목\n\n> 인용문입니다.\n\n1. 순서 하나\n2. 순서 둘\n\n" + "설명하는 글이 이어집니다. ".repeat(20) + "\n\n";
    const body = block.repeat(25); // 컨테이너 줄 150개, 줄 약 300개
    expect(violationOf(body)).toBeNull();
    const { html } = await rendered(body);
    expect(html).toContain("<blockquote>");
  });

  // 상한 직전의 최악 입력: 컨테이너 표지를 상한까지 채우고 남은 줄은 마지막 컨테이너에 이어지는 줄(가장 비싼 모양)로 채운다. 개발 PC에서 0.1~0.5초.
  // 표지 수는 줄마다 모두 센다: 평평한 목록은 줄당 1개라 2,000항목이 통과하고, 한 줄 안의 중첩은 표지 수만큼 센다.
  describe("상한 직전의 최악 입력은 거절되지 않고 렌더된다(깊이 초과만 예외)", () => {
    const M = MARKDOWN_LIMITS.maxContainerMarkers;
    const lazy = (rest: number) => "채우는 글입니다 채우는 글입니다.\n".repeat(Math.max(0, rest));
    const perLine = (marker: string, k: number, lines = Math.floor(M / k)) => `${marker.repeat(k)}a\n`.repeat(lines);
    // 깊이 상한(32) 안에서 줄마다 표지를 가장 많이 쓰는 모양은 깊이 검사(파싱 뒤)에 걸리는 모양도 포함한다. 서버의 시간 제한(풀)이 있으므로 여기서는 시간이 아니라 결과의 모양을 본다.
    const shapes: Record<string, string> = {
      "평평한 목록 2,000항목": "- a\n".repeat(M),
      "평평한 번호 목록 2,000항목": "1. a\n".repeat(M),
      "붙어 있는 인용 줄": "> a\n".repeat(M),
      "인용 줄 사이에 빈 줄": "> a\n\n".repeat(M / 2),
      "한 줄에 목록 표지 32개": perLine("- ", 32),
      "한 줄에 목록 표지 10개": perLine("- ", 10),
      "한 줄에 목록 표지 5개": perLine("- ", 5),
      "한 줄에 인용 표지 32개": perLine("> ", 32),
      "한 줄에 인용 표지 20개": perLine("> ", 20),
      "인용 + 목록 표지 16쌍": perLine("> - ", 16, Math.floor(M / 32)),
      "들여쓴 중첩 목록(계단)": Array.from({ length: M }, (_, i) => `${"  ".repeat(i % 12)}- 항목 ${i}`).join("\n") + "\n",
      "표 구분선": "| a | b |\n| - | - |\n| 1 | 2 |\n\n".repeat(M / 4),
    };
    it.each(Object.entries(shapes))("%s", async (_name, head) => {
      const used = head.split("\n").length;
      const body = (head + lazy(MARKDOWN_LIMITS.maxLines - used - 1)).slice(0, MATERIAL_BODY_MAX_CHARS); // 줄은 상한까지 채우고 글자 수 상한에서 자른다
      expect(body.replace(/\n$/, "").split("\n").length).toBeLessThanOrEqual(MARKDOWN_LIMITS.maxLines);
      const violation = violationOf(body);
      if (violation) expect(violation.code, "깊이 초과만 파싱 뒤에 걸려도 된다").toBe("markdown_too_deep");
      const { html } = await rendered(body);
      expect(html.length).toBeGreaterThan(0);
      expect(precheckLines(body), "표지·줄 상한 직전이라 사전 검사는 통과한다").toBeNull();
    }, 60_000);

    it("평평한 목록 400개·2,000개는 통과하고 그대로 렌더된다", async () => {
      for (const n of [400, MARKDOWN_LIMITS.maxLines]) {
        const body = Array.from({ length: n }, (_, i) => `- 항목 ${i}`).join("\n");
        expect(violationOf(body)).toBeNull();
        expect((await renderBody(body)).match(/<li>/g)).toHaveLength(n);
      }
    });
  });

  // micromark는 `\n`뿐 아니라 `\r\n`, `\r` 단독도 줄 끝으로 본다. `\n`만 줄 끝으로 세면 `\r` 줄바꿈이 줄·컨테이너 수 검사를 피해 파서에 닿는다(5만 자 `"> a\r\r"`가 저장 검사 17.8초).
  describe("`\\r`·`\\r\\n` 줄바꿈도 같은 상한에 걸린다 (사전 검사가 거절, 렌더는 폴백, 저장 400 markdown_too_many_blocks)", () => {
    const variants: Record<string, string> = {
      "> a CR CR": "> a\r\r".repeat(10_000),
      "> a CR": "> a\r".repeat(12_500),
      "> a CRLF CRLF": "> a\r\n\r\n".repeat(7_000),
      "- a CR CR": "- a\r\r".repeat(10_000),
      "가 CR (줄 수 상한)": "가\r".repeat(MARKDOWN_LIMITS.maxLines + 1),
      "가 CRLF (줄 수 상한)": "가\r\n".repeat(MARKDOWN_LIMITS.maxLines + 1),
    };
    it.each(Object.entries(variants))("%s", async (_name, raw) => {
      await expectRejectedBeforeParser(raw.slice(0, MATERIAL_BODY_MAX_CHARS), "markdown_too_many_blocks");
    });
  });

  describe("상한을 넘는 입력은 파서를 부르지 않는다 (사전 검사가 거절, 렌더는 폴백, 저장은 400 markdown_too_many_blocks)", () => {
    const M = MARKDOWN_LIMITS.maxContainerMarkers;
    const over: Record<string, string> = {
      "표지 합계 초과(인용)": "> 인용 글\n".repeat(M + 1),
      "표지 합계 초과(인용, 줄 상한 안: 줄마다 표지 2개)": "> > 인용 글\n".repeat(M / 2 + 1),
      "표지 합계 초과(목록)": "- 항목\n".repeat(M + 1),
      "표지 합계 초과(번호 목록 1))": "1) 항목\n".repeat(M + 1),
      "표지 합계 초과(코드 펜스)": "```\nx\n```\n".repeat(M / 2 + 1),
      "표지 합계 초과(표 구분선)": "| a |\n| - |\n\n".repeat(M + 1),
      "표지 합계 초과(앞 공백·인용 접두·목록)": "  > - 항목\n".repeat(M / 2 + 1),
      "표지 합계 초과(한 줄 중첩 10단 × 줄)": "- ".repeat(10).concat("a\n").repeat(M / 10 + 1),
      "줄 수 상한 초과": "가\n".repeat(MARKDOWN_LIMITS.maxLines + 1),
      "5만 자 인용 5,500개(지난 2~7초 입력)": "> 인용문입니다.\n\n".repeat(MATERIAL_BODY_MAX_CHARS).slice(0, MATERIAL_BODY_MAX_CHARS),
    };
    it.each(Object.entries(over))("%s", async (_name, body) => {
      await expectRejectedBeforeParser(body, "markdown_too_many_blocks");
    });

    // 한 줄의 표지가 깊이 상한(32)을 넘으면 그 한 줄이 이미 깊이 초과다: 파서 없이 같은 코드(markdown_too_deep)로 거른다(`- ` × 2,000 한 줄이 파서에서 2초 넘게 걸렸다).
    it.each([
      ["인용 33개 한 줄", `${"> ".repeat(MARKDOWN_LIMITS.maxDepth + 1)}a`],
      ["목록 표지 33개 한 줄", `${"- ".repeat(MARKDOWN_LIMITS.maxDepth + 1)}a`],
      ["목록 표지 2,000개 한 줄", `${"- ".repeat(M)}a`],
      ["인용 + 목록 표지 한 줄 60개", `${"> - ".repeat(30)}a`],
    ])("한 줄 중첩 공격: %s는 파서 없이 markdown_too_deep", async (_name, body) => {
      await expectRejectedBeforeParser(body, "markdown_too_deep");
    });

    it("상한 바로 아래(표지 합계 2,000개·줄 2,000개)는 통과한다", () => {
      expect(violationOf("> 인용 글\n".repeat(M))).toBeNull();
      expect(violationOf("가\n".repeat(MARKDOWN_LIMITS.maxLines - 1) + "가")).toBeNull();
      expect(violationOf("가\n".repeat(MARKDOWN_LIMITS.maxLines))).toBeNull(); // 끝의 줄바꿈 뒤 빈 조각은 줄이 아니다
    });

    it("표지가 아닌 줄(문장 속 하이픈·숫자·별표 강조·수평선)은 표지로 세지 않는다", () => {
      const body = ["가-나 다 - 라", "2020년 3월 1일", "*강조* 글", "***", "---", "1.5배 빠르다", "-하이픈으로 시작"].join("\n").concat("\n").repeat(250); // 줄 1,750개
      expect(violationOf(body)).toBeNull();
    });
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
    const { html } = await rendered(body);
    expect(html).toContain("<table>");
    expect(html).toContain('class="katex');
  });

  it("상한을 넘는 글은 렌더 전에 걸러져 빠르게 원문 표시로 끝난다", async () => {
    const body = "| a | b |\n| - | - |\n" + "| 1 | 2 |\n".repeat(MARKDOWN_LIMITS.maxTableCells / 2 + 1); // 칸 2,002개, 줄 약 1,000개(줄 상한 안)
    expect(violationOf(body)?.code).toBe("markdown_table_too_large");
    const { html } = await rendered(body);
    expect(html.startsWith("<pre><code>")).toBe(true);
  });
});
