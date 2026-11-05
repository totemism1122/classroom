// 시드 자료에 붙는 링크 다섯 개를 모아 둔 곳. 실기기 확인 때는 환경변수로 내 공개 영상·문서 주소로 바꾼다(.env에 적어도 된다).
//   SEED_YOUTUBE_URL, SEED_VIMEO_URL, SEED_GDOC_DOCUMENT_URL, SEED_GDOC_SHEET_URL, SEED_GDOC_SLIDES_URL
// 기본값은 널리 공개된 예시 주소이고 언제까지 유지된다는 보장은 없다. 열리지 않으면 위 환경변수로 바꾼다.
// 주소는 자료 링크와 같은 파서(parseLink)로 검사한다: 지원하지 않는 주소나 종류가 맞지 않는 주소(시트 칸에 문서 주소 등)는 시드를 시작하기 전에 어느 변수인지 알려 주고 멈춘다.
import { parseLink, type GdocKind } from "@/modules/materials/links";

type LinkSpec = { env: string; label: string; fallback: string; check: (link: ReturnType<typeof parseLink>) => boolean };

const gdoc = (docKind: GdocKind) => (link: ReturnType<typeof parseLink>) => link.kind === "gdoc_link" && link.docKind === docKind;
const video = (provider: "youtube" | "vimeo") => (link: ReturnType<typeof parseLink>) => link.kind === "video_link" && link.provider === provider;

export const SEED_LINKS = {
  // 유튜브가 처음 올린 영상("Me at the zoo"): 가장 오래 유지될 주소다.
  youtube: { env: "SEED_YOUTUBE_URL", label: "유튜브 영상", fallback: "https://www.youtube.com/watch?v=jNQXAC9IVRw", check: video("youtube") },
  // Vimeo 플레이어 문서가 예시로 쓰는 공개 영상.
  vimeo: { env: "SEED_VIMEO_URL", label: "Vimeo 영상", fallback: "https://vimeo.com/76979871", check: video("vimeo") },
  // 아래 셋은 구글이 개발자 예제용으로 공개해 둔 문서·시트·슬라이드다(링크가 있는 누구나 보기).
  document: {
    env: "SEED_GDOC_DOCUMENT_URL",
    label: "구글 문서",
    fallback: "https://docs.google.com/document/d/195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE/edit",
    check: gdoc("document"),
  },
  sheet: {
    env: "SEED_GDOC_SHEET_URL",
    label: "구글 시트",
    fallback: "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit",
    check: gdoc("spreadsheets"),
  },
  slides: {
    env: "SEED_GDOC_SLIDES_URL",
    label: "구글 슬라이드",
    fallback: "https://docs.google.com/presentation/d/1EAYk18WDjIG-zp_0vLm3CsfQh_i8eXc67Jo2O9C6Vuc/edit",
    check: gdoc("presentation"),
  },
} as const satisfies Record<string, LinkSpec>;

export type SeedLinks = Record<keyof typeof SEED_LINKS, string>;

/** 환경변수(없거나 비어 있으면 기본값)에서 링크를 읽고 검사한다. 잘못된 값은 변수 이름을 넣은 오류로 던진다. */
export function readSeedLinks(env: Record<string, string | undefined> = process.env): SeedLinks {
  const links = {} as SeedLinks;
  for (const [key, spec] of Object.entries(SEED_LINKS) as [keyof SeedLinks, LinkSpec][]) {
    const value = env[spec.env]?.trim() || spec.fallback;
    let ok = false;
    try {
      ok = spec.check(parseLink(value));
    } catch {
      // 지원하지 않는 주소: 아래에서 같은 오류로 알린다
    }
    if (!ok) throw new Error(`${spec.env}의 값이 ${spec.label} 주소가 아닙니다. 공개된 ${spec.label} 주소를 넣어 주세요.`);
    links[key] = value;
  }
  return links;
}
