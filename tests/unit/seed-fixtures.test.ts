import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bufferSource, sniffUpload, type UploadKind } from "@/modules/files/sniff";
import { parseProblemLines } from "@/modules/problems/import-parse";
import { readProblemLines } from "@/modules/problems/import-xlsx";
import { inspectMarkdown } from "@/modules/problems/render";
import { readSeedLinks, SEED_LINKS } from "../../scripts/seed-links";

// 시드의 샘플 파일(scripts/fixtures/)과 링크 설정(scripts/seed-links.ts). 파일은 서버의 업로드 검사(sniff)를 통과하는 진짜 모양이어야 하고,
// 문항 일괄 등록 예시는 그대로 올려도 통과해야 한다.

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "..", "..", "scripts", "fixtures", name));

describe("샘플 파일", () => {
  it.each<[string, UploadKind]>([
    ["hangul-check.pdf", "pdf"],
    ["worksheet.pdf", "pdf"],
    ["lesson-notes.pdf", "pdf"],
    ["score-table.pdf", "pdf"],
    ["unit-plan.pdf", "pdf"],
    ["lesson-notes.docx", "docx"],
    ["score-table.xlsx", "xlsx"],
    ["problem-import-example.xlsx", "xlsx"],
    ["unit-plan.hwp", "hwp"],
    ["quadratic-graph.png", "image"],
    ["distance-figure.png", "image"],
    ["venn.png", "image"],
  ])("%s는 업로드 검사를 %s로 통과한다", async (name, kind) => {
    const result = await sniffUpload(name, bufferSource(fixture(name)));
    expect(result).toMatchObject({ ok: true, format: { kind } });
  });

  it("pdf는 글꼴을 포함한다(어느 기기에서도 한글이 같은 모양으로 나오고, 글자를 복사·검색할 수 있다)", () => {
    for (const name of ["hangul-check.pdf", "worksheet.pdf"]) {
      const text = fixture(name).toString("latin1");
      expect(text, name).toContain("/FontFile2");
      expect(text, name).toContain("/ToUnicode");
    }
  });

  it("문항 일괄 등록 예시는 오류 없이 통과하고 하·중·상이 모두 있다", async () => {
    const parsed = parseProblemLines(await readProblemLines(fixture("problem-import-example.xlsx")), inspectMarkdown);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rows).toHaveLength(6);
    expect(new Set(parsed.rows.map((row) => row.difficulty))).toEqual(new Set(["low", "mid", "high"]));
  });
});

describe("시드 링크", () => {
  it("환경변수가 없거나 비어 있으면 기본값(주석이 붙은 예시 주소)을 쓴다", () => {
    const links = readSeedLinks({ SEED_YOUTUBE_URL: "  " });
    expect(Object.keys(links).sort()).toEqual(Object.keys(SEED_LINKS).sort());
    expect(links.youtube).toBe(SEED_LINKS.youtube.fallback);
  });

  it("환경변수로 영상·문서 주소를 바꾼다", () => {
    const links = readSeedLinks({ SEED_VIMEO_URL: "https://vimeo.com/123456789", SEED_GDOC_SLIDES_URL: `https://docs.google.com/presentation/d/${"a".repeat(30)}/edit` });
    expect(links.vimeo).toBe("https://vimeo.com/123456789");
    expect(links.slides).toContain("/presentation/d/");
  });

  it.each([
    ["SEED_YOUTUBE_URL", "https://example.test/watch?v=jNQXAC9IVRw"],
    ["SEED_YOUTUBE_URL", "https://vimeo.com/76979871"], // 종류가 다르다
    ["SEED_GDOC_SHEET_URL", SEED_LINKS.document.fallback], // 시트 자리에 문서
    ["SEED_GDOC_DOCUMENT_URL", "not a url"],
  ])("%s에 알맞지 않은 주소(%s)를 넣으면 변수 이름을 알린다", (name, value) => {
    expect(() => readSeedLinks({ [name]: value })).toThrow(name);
  });
});
