import { describe, expect, it } from "vitest";
import { HttpError } from "@/lib/errors";
import { linkEmbed, parseLink, UNSUPPORTED_LINK_MESSAGE } from "@/modules/materials/links";

// 링크 파서(이슈 #49, ADR 0018 4절). 교사가 붙인 주소에서 종류와 ID만 뽑고, 저장·임베드·검사에 쓰는 주소는 서버가 다시 만든다.
const DOC_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-aBcD"; // 43자
const YT = "dQw4w9WgXcQ";

const rejected = (input: string) => {
  try {
    parseLink(input);
  } catch (error) {
    expect(error, input).toBeInstanceOf(HttpError);
    expect((error as HttpError).status, input).toBe(400);
    expect((error as HttpError).code, input).toBe("unsupported_link");
    expect((error as HttpError).message, input).toBe(UNSUPPORTED_LINK_MESSAGE);
    return true;
  }
  return false;
};

describe("구글 문서·시트·슬라이드", () => {
  it.each([
    ["document", `https://docs.google.com/document/d/${DOC_ID}/edit`],
    ["document", `https://docs.google.com/document/d/${DOC_ID}/edit?usp=sharing`],
    ["document", `https://docs.google.com/document/d/${DOC_ID}/preview`],
    ["document", `https://docs.google.com/document/d/${DOC_ID}`],
    ["document", `https://docs.google.com/document/d/${DOC_ID}/`],
    ["document", `https://docs.google.com/document/u/0/d/${DOC_ID}/edit`],
    ["document", `  https://docs.google.com/document/d/${DOC_ID}/edit#heading=h.abc  `],
    ["document", `http://docs.google.com/document/d/${DOC_ID}/edit`],
    ["document", `HTTPS://DOCS.GOOGLE.COM/document/d/${DOC_ID}/edit`],
    ["spreadsheets", `https://docs.google.com/spreadsheets/d/${DOC_ID}/edit#gid=0`],
    ["presentation", `https://docs.google.com/presentation/d/${DOC_ID}/edit?slide=id.p`],
  ])("%s: %s", (docKind, input) => {
    const link = parseLink(input);
    expect(link).toMatchObject({ kind: "gdoc_link", docKind, docId: DOC_ID });
    // 저장하는 주소는 교사가 붙인 값이 아니라 서버가 다시 만든 /preview 주소다.
    expect(link.url).toBe(`https://docs.google.com/${docKind}/d/${DOC_ID}/preview`);
  });

  it("저장한 /preview 주소를 다시 파싱해도 같은 결과다 (저장값에서 임베드 정보를 만든다)", () => {
    const first = parseLink(`https://docs.google.com/document/d/${DOC_ID}/edit`);
    expect(parseLink(first.url)).toEqual(first);
  });

  it("임베드는 /preview iframe 주소와 새 창 주소(같은 주소)", () => {
    const link = parseLink(`https://docs.google.com/spreadsheets/d/${DOC_ID}/edit`);
    expect(linkEmbed(link)).toEqual({
      provider: "gdoc",
      embedUrl: `https://docs.google.com/spreadsheets/d/${DOC_ID}/preview`,
      openUrl: `https://docs.google.com/spreadsheets/d/${DOC_ID}/preview`,
    });
  });
});

describe("유튜브", () => {
  it.each([
    `https://www.youtube.com/watch?v=${YT}`,
    `https://youtube.com/watch?v=${YT}`,
    `https://m.youtube.com/watch?v=${YT}`,
    `https://www.youtube.com/watch?v=${YT}&t=30s`,
    `https://www.youtube.com/watch?feature=share&v=${YT}`,
    `https://www.youtube.com/watch?v=${YT}&list=PLabc123&index=2`,
    `https://youtu.be/${YT}`,
    `https://youtu.be/${YT}?t=42`,
    `https://youtu.be/${YT}?si=abcDEF`,
    `https://youtu.be/${YT}/`,
    `https://www.youtube.com/shorts/${YT}`,
    `https://www.youtube.com/shorts/${YT}?feature=share`,
    `https://www.youtube.com/embed/${YT}`,
    `https://www.youtube.com/embed/${YT}?rel=0`,
    `https://www.youtube-nocookie.com/embed/${YT}`,
    `http://youtu.be/${YT}`,
    `  https://youtu.be/${YT}\n`,
  ])("%j", (input) => {
    const link = parseLink(input);
    expect(link).toMatchObject({ kind: "video_link", provider: "youtube", videoId: YT });
    expect(link.url).toBe(`https://www.youtube.com/watch?v=${YT}`);
  });

  it("임베드는 youtube-nocookie, rel=0, enablejsapi=1 (이어보기 API용), playsinline=1 (아이폰·아이패드 제자리 재생)", () => {
    expect(linkEmbed(parseLink(`https://youtu.be/${YT}`))).toEqual({
      provider: "youtube",
      embedUrl: `https://www.youtube-nocookie.com/embed/${YT}?rel=0&enablejsapi=1&playsinline=1`,
      openUrl: `https://www.youtube.com/watch?v=${YT}`,
    });
  });
});

describe("Vimeo", () => {
  it.each([
    "https://vimeo.com/123456789",
    "https://www.vimeo.com/123456789",
    "https://vimeo.com/123456789/",
    "https://vimeo.com/123456789?share=copy",
    "https://player.vimeo.com/video/123456789",
  ])("%s", (input) => {
    const link = parseLink(input);
    expect(link).toMatchObject({ kind: "video_link", provider: "vimeo", videoId: "123456789" });
    expect(link).not.toHaveProperty("hash");
    expect(link.url).toBe("https://vimeo.com/123456789");
  });

  it("임베드는 player.vimeo.com, 추적 방지(dnt=1)", () => {
    expect(linkEmbed(parseLink("https://vimeo.com/123456789"))).toEqual({
      provider: "vimeo",
      embedUrl: "https://player.vimeo.com/video/123456789?dnt=1",
      openUrl: "https://vimeo.com/123456789",
    });
  });

  // 일부 공개 영상: 해시가 있어야 재생된다(절대 규칙 7). 형식을 검사한 해시만 보관하고 임베드 주소는 서버가 다시 만든다.
  it.each([
    "https://vimeo.com/123456789/abcdef1234",
    "https://vimeo.com/123456789/abcdef1234/",
    "https://vimeo.com/123456789?h=abcdef1234",
    "https://player.vimeo.com/video/123456789?h=abcdef1234",
    "https://player.vimeo.com/video/123456789?h=abcdef1234&title=0&byline=0",
    "https://vimeo.com/123456789/abcdef1234?h=abcdef1234",
    "https://vimeo.com/123456789/abcdef",
    `https://vimeo.com/123456789/${"a1".repeat(10)}`,
  ])("일부 공개 영상 %s", (input) => {
    const link = parseLink(input);
    const hash = /[0-9a-f]{6,20}/.exec(input.replace("123456789", ""))![0];
    expect(link).toMatchObject({ kind: "video_link", provider: "vimeo", videoId: "123456789", hash });
    expect(link.url).toBe(`https://vimeo.com/123456789/${hash}`);
    expect(linkEmbed(link)).toEqual({
      provider: "vimeo",
      embedUrl: `https://player.vimeo.com/video/123456789?h=${hash}&dnt=1`,
      openUrl: `https://vimeo.com/123456789/${hash}`,
    });
  });

  it("저장한 해시 주소를 다시 파싱해도 같은 결과다", () => {
    const first = parseLink("https://player.vimeo.com/video/123456789?h=abcdef1234");
    expect(parseLink(first.url)).toEqual(first);
  });
});

describe("지원하지 않는 주소·악성 주소는 모두 400 unsupported_link와 안내 문구", () => {
  const longQuery = "a".repeat(2100);
  it.each([
    // 빈 값·형식 오류
    "",
    "   ",
    "not a url",
    "docs.google.com/document/d/" + DOC_ID,
    `//docs.google.com/document/d/${DOC_ID}/edit`,
    // 스킴
    `javascript:alert(1)//docs.google.com/document/d/${DOC_ID}`,
    `data:text/html,<script>alert(1)</script>`,
    `file:///etc/passwd`,
    `ftp://docs.google.com/document/d/${DOC_ID}/edit`,
    `blob:https://docs.google.com/${DOC_ID}`,
    // 호스트 위장
    `https://docs.google.com.evil.example/document/d/${DOC_ID}/edit`,
    `https://evil.example/docs.google.com/document/d/${DOC_ID}/edit`,
    `https://evil.example/document/d/${DOC_ID}/edit?x=docs.google.com`,
    `https://docs.google.com@evil.example/document/d/${DOC_ID}/edit`,
    `https://user:pass@docs.google.com/document/d/${DOC_ID}/edit`,
    `https://docs.google.com:8443/document/d/${DOC_ID}/edit`,
    `https://docs.google.com.:443/document/d/${DOC_ID}/edit`,
    `https://docs.google.com\\@evil.example/document/d/${DOC_ID}/edit`,
    `https://drive.google.com/file/d/${DOC_ID}/view`,
    `https://sites.google.com/document/d/${DOC_ID}/edit`,
    `https://notdocs.google.com/document/d/${DOC_ID}/edit`,
    `https://www.google.com/url?q=https://docs.google.com/document/d/${DOC_ID}/edit`,
    `https://youtube.com.evil.example/watch?v=${YT}`,
    `https://evil.example/watch?v=${YT}`,
    `https://youtu.be.evil.example/${YT}`,
    `https://vimeo.com.evil.example/123456789`,
    // 내부 주소·SSRF
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1/",
    "http://localhost:3000/api/health",
    "http://[::1]/",
    "http://0x7f000001/",
    "http://2130706433/",
    `http://169.254.169.254/document/d/${DOC_ID}/edit`,
    // 경로·ID 오류
    "https://docs.google.com/",
    "https://docs.google.com/forms/d/" + DOC_ID + "/edit",
    "https://docs.google.com/document/d/short/edit",
    `https://docs.google.com/document/d/${"A".repeat(24)}/edit`,
    `https://docs.google.com/document/d/${"A".repeat(101)}/edit`,
    `https://docs.google.com/document/d/${DOC_ID}%2F..%2Fx/edit`,
    `https://docs.google.com/document/d/e/2PACX-1vT${"x".repeat(60)}/pub`,
    `https://docs.google.com/document/${DOC_ID}/edit`,
    `https://docs.google.com/document/d//edit`,
    `https://docs.google.com/spreadsheet/ccc?key=${DOC_ID}`,
    // 유튜브·Vimeo 형식 오류
    "https://www.youtube.com/watch",
    "https://www.youtube.com/watch?v=",
    "https://www.youtube.com/watch?v=short",
    `https://www.youtube.com/watch?v=${YT}x`,
    `https://www.youtube.com/watch?v=${YT}%27%3E%3Cscript%3E`,
    `https://www.youtube.com/channel/UC${"a".repeat(22)}`,
    "https://www.youtube.com/playlist?list=PLabc123",
    `https://youtu.be/`,
    `https://youtu.be/${YT}/extra`,
    `https://www.youtube.com/shorts/`,
    `https://www.youtube.com/embed/videoseries?list=PLabc123`,
    `https://music.youtube.com/watch?v=${YT}`,
    "https://vimeo.com/abc",
    "https://vimeo.com/channels/staffpicks/123456789",
    "https://vimeo.com/1234567890123",
    // Vimeo 해시 오류·악성 해시
    "https://vimeo.com/123456789/abcde", // 5자
    `https://vimeo.com/123456789/${"a".repeat(21)}`, // 21자
    "https://vimeo.com/123456789/ABCDEF1234", // 대문자
    "https://vimeo.com/123456789/ghijkl1234",
    "https://vimeo.com/123456789/abcdef1234/extra",
    "https://vimeo.com/123456789/abc%2Fdef",
    "https://vimeo.com/123456789/abcdef12%26x=1",
    "https://vimeo.com/123456789/..",
    "https://player.vimeo.com/video/123456789?h=",
    "https://player.vimeo.com/video/123456789?h=abc",
    "https://player.vimeo.com/video/123456789?h=abcdef1234%22%3E%3Cscript%3E",
    "https://player.vimeo.com/video/123456789?h=abcdef1234&h=zzzzzz1234",
    "https://player.vimeo.com/video/123456789/abcdef1234",
    "https://vimeo.com/123456789/abcdef1234?h=123456abcd", // 경로와 쿼리의 해시가 다르다
    "https://vimeo.com/abc/abcdef1234",
    "https://player.vimeo.com/123456789",
    // 공백·제어 문자·길이
    `https://youtu.be/${YT} https://evil.example`,
    `https://youtu.be/${YT}\u0000`,
    `https://youtu.be/${YT}\r\nHost: evil.example`,
    `https://docs.google.com/document/d/${DOC_ID}/edit?${longQuery}`,
    // 지원하지 않는 서비스
    "https://www.naver.com/",
    "https://example.com/video.mp4",
  ])("%j", (input) => {
    expect(rejected(input)).toBe(true);
  });

  it("문자열이 아닌 값도 같은 오류다", () => {
    expect(rejected(undefined as never)).toBe(true);
    expect(rejected(null as never)).toBe(true);
    expect(rejected(123 as never)).toBe(true);
  });

  it("안내 문구는 지원하는 주소 종류를 알려 준다", () => {
    expect(UNSUPPORTED_LINK_MESSAGE).toMatch(/구글 문서/);
    expect(UNSUPPORTED_LINK_MESSAGE).toMatch(/유튜브/);
    expect(UNSUPPORTED_LINK_MESSAGE).toMatch(/Vimeo/);
  });
});
