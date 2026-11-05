import { cpSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// PDF.js 데이터 파일(cMap·표준 글꼴)을 같은 출처 정적 경로로 복사한다(이슈 #50, ADR 0018 이력).
// 한글 pdf는 predefined CMap(UniKS-UCS2-H·KSCms-UHC-H 등)이나 Adobe-Korea1 글꼴에 ToUnicode가 없을 때 cMap 파일이 있어야 글자가 그려진다.
// 경로에 pdfjs-dist 버전을 넣어(`/pdfjs/<버전>/…`) 버전을 올릴 때 브라우저 캐시가 옛 파일과 섞이지 않게 하고, 이전 버전 폴더는 지운다.
// `public/pdfjs`는 생성물이라 git에 올리지 않는다(.gitignore). 실행 시점: pnpm build(Docker 빌드 포함), pnpm dev 시작 전, E2E 하네스의 빌드 앞.

const root = join(import.meta.dirname, "..");
const DATA_DIRS = ["cmaps", "standard_fonts"] as const;

/** pdfjs-dist 패키지(from)의 데이터 폴더를 to/<버전>/ 아래로 복사한다. to 아래의 이전 내용은 지운다. 복사한 폴더를 돌려준다. */
export function copyPdfjsData(from = join(root, "node_modules", "pdfjs-dist"), to = join(root, "public", "pdfjs")): string {
  const { version } = JSON.parse(readFileSync(join(from, "package.json"), "utf8")) as { version: string };
  rmSync(to, { recursive: true, force: true });
  const dest = join(to, version);
  for (const name of DATA_DIRS) cpSync(join(from, name), join(dest, name), { recursive: true });
  return dest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(`pdfjs 데이터 파일을 ${copyPdfjsData()}에 복사했습니다.`);
