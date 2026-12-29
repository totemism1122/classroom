import { HttpError } from "@/lib/errors";

// 자료 링크 파서(ADR 0018 4절, ADR 0003). 교사가 붙인 주소에서 **종류와 ID만** 뽑고, 저장·임베드·공개 검사에 쓰는 주소는 모두 서버가 그 값으로 다시 만든다.
// 교사 입력은 호스트·경로·쿼리 어디에도 그대로 들어가지 않는다(SSRF·오픈 리다이렉트·iframe 주입 방어).
//  - 구글 문서: docs.google.com 의 문서·시트·슬라이드 → `https://docs.google.com/<종류>/d/<ID>/preview` (ID는 `^[A-Za-z0-9_-]{25,100}$`)
//  - 유튜브: watch·youtu.be·shorts·embed → ID 11자 → 저장은 `https://www.youtube.com/watch?v=<ID>`, 임베드는 youtube-nocookie(rel=0, playsinline=1)
//  - Vimeo: vimeo.com/<숫자>, player.vimeo.com/video/<숫자> → 저장은 `https://vimeo.com/<숫자>`. 일부 공개 영상은 해시(`vimeo.com/<숫자>/<해시>`, `?h=<해시>`)가 있어야
//    재생되므로 `^[0-9a-f]{6,20}$`를 통과한 해시를 함께 보관한다(`https://vimeo.com/<숫자>/<해시>`). 임베드는 서버가 `?h=<해시>&dnt=1`로 다시 조립한다.
// 지원하지 않는 주소는 모두 같은 400(unsupported_link)과 안내 문구다.

export const UNSUPPORTED_LINK_MESSAGE =
  "지원하지 않는 주소입니다. 구글 문서·시트·슬라이드(docs.google.com), 유튜브(watch·youtu.be·shorts·embed), Vimeo 주소만 붙일 수 있습니다.";

const unsupported = () => new HttpError(400, UNSUPPORTED_LINK_MESSAGE, "unsupported_link");

const MAX_URL_LENGTH = 2048;
const GDOC_HOST = "docs.google.com";
const GDOC_KINDS = ["document", "spreadsheets", "presentation"] as const;
const GDOC_ID = /^[A-Za-z0-9_-]{25,100}$/;
const GDOC_PATH = /^\/(document|spreadsheets|presentation)\/(?:u\/\d{1,2}\/)?d\/([^/]+)(?:\/.*)?$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"]);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com"]);
const VIMEO_PLAYER_HOST = "player.vimeo.com";
const VIMEO_ID = /^\d{1,12}$/;
const VIMEO_HASH = /^[0-9a-f]{6,20}$/;

export type GdocKind = (typeof GDOC_KINDS)[number];
/** 구글 문서를 가리키는 값: 종류와 ID만. 요청·저장 주소는 이 값으로 만든다. */
export type GdocRef = { docKind: GdocKind; docId: string };

export type ParsedLink =
  | ({ kind: "gdoc_link"; url: string } & GdocRef)
  | { kind: "video_link"; url: string; provider: "youtube" | "vimeo"; videoId: string; /** Vimeo 일부 공개 영상의 해시 */ hash?: string };

/** 구글 문서의 /preview 주소. 저장(external_url)·iframe·공개 검사(HEAD)가 모두 이 한 곳에서 만든 주소를 쓴다. 종류·ID를 다시 검사해 다른 값은 던진다. */
export function gdocPreviewUrl({ docKind, docId }: GdocRef): string {
  if (!(GDOC_KINDS as readonly string[]).includes(docKind) || !GDOC_ID.test(docId)) throw unsupported();
  return `https://${GDOC_HOST}/${docKind}/d/${docId}/preview`;
}

const youtubeUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const vimeoUrl = (id: string, hash?: string) => `https://vimeo.com/${id}${hash ? `/${hash}` : ""}`;

function parseHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  // 공백·제어 문자가 섞인 값(헤더 주입·두 주소 이어 붙이기)은 파서에 넘기지 않는다.
  if (text === "" || text.length > MAX_URL_LENGTH || /[\s\p{C}]/u.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  // 우리는 이 주소로 요청하지 않고 ID만 쓰지만, 로그인 정보·포트가 붙은 주소는 정상 공유 링크가 아니므로 거른다.
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "" || url.port !== "") return null;
  return url;
}

function parseGdoc(url: URL): ParsedLink | null {
  if (url.hostname !== GDOC_HOST) return null;
  const match = GDOC_PATH.exec(url.pathname);
  if (!match || !GDOC_ID.test(match[2])) return null;
  const ref: GdocRef = { docKind: match[1] as GdocKind, docId: match[2] };
  return { kind: "gdoc_link", ...ref, url: gdocPreviewUrl(ref) };
}

function parseYoutube(url: URL): ParsedLink | null {
  let id: string | null = null;
  if (url.hostname === "youtu.be") {
    id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? null;
  } else if (YOUTUBE_HOSTS.has(url.hostname)) {
    if (url.pathname === "/watch") id = url.searchParams.get("v");
    else id = /^\/(?:shorts|embed)\/([^/]+)\/?$/.exec(url.pathname)?.[1] ?? null;
  }
  // embed/videoseries는 재생목록 임베드의 자리표시 이름인데 우연히 11자다. 영상 ID가 아니다.
  if (id === null || !YOUTUBE_ID.test(id) || id === "videoseries") return null;
  return { kind: "video_link", provider: "youtube", videoId: id, url: youtubeUrl(id) };
}

function parseVimeo(url: URL): ParsedLink | null {
  let match: RegExpExecArray | null = null;
  if (VIMEO_HOSTS.has(url.hostname)) match = /^\/(\d+)(?:\/([^/]+))?\/?$/.exec(url.pathname);
  else if (url.hostname === VIMEO_PLAYER_HOST) match = /^\/video\/(\d+)\/?$/.exec(url.pathname);
  if (!match || !VIMEO_ID.test(match[1])) return null;
  // 해시는 경로(vimeo.com/<id>/<hash>) 또는 쿼리(?h=)에 있다. 있으면 형식을 검사하고, 둘 다 있으면 같아야 한다. 형식이 틀린 해시는 무시하지 않고 거절한다.
  const hashes = [match[2], ...url.searchParams.getAll("h")].filter((h): h is string => h !== undefined);
  if (hashes.some((h) => !VIMEO_HASH.test(h)) || new Set(hashes).size > 1) return null;
  const hash = hashes[0];
  return { kind: "video_link", provider: "vimeo", videoId: match[1], ...(hash ? { hash } : {}), url: vimeoUrl(match[1], hash) };
}

/** 교사가 붙인 주소를 해석한다. 지원하지 않는 주소는 400. 반환값의 url이 DB에 저장하는 정규화 주소다. */
export function parseLink(raw: string): ParsedLink {
  const url = parseHttpUrl(raw);
  const link = url && (parseGdoc(url) ?? parseYoutube(url) ?? parseVimeo(url));
  if (!link) throw unsupported();
  return link;
}

/** 학생·교사 화면이 그대로 쓰는 임베드 정보. 저장한 정규화 주소에서 다시 만든다(CSP frame-src의 세 호스트만, ADR 0019). */
export type LinkEmbed = { provider: "gdoc" | "youtube" | "vimeo"; embedUrl: string; openUrl: string };

export function linkEmbed(link: ParsedLink): LinkEmbed {
  if (link.kind === "gdoc_link") return { provider: "gdoc", embedUrl: link.url, openUrl: link.url };
  if (link.provider === "youtube") {
    return { provider: "youtube", embedUrl: `https://www.youtube-nocookie.com/embed/${link.videoId}?rel=0&enablejsapi=1&playsinline=1`, openUrl: link.url };
  }
  const hash = link.hash ? `h=${link.hash}&` : "";
  return { provider: "vimeo", embedUrl: `https://player.vimeo.com/video/${link.videoId}?${hash}dnt=1`, openUrl: link.url };
}
