import { join } from "node:path";
import { pathToFileURL } from "node:url";

// 시드를 시험에서 돌리는 node 인자: 구글 문서 공개 검사의 실제 HEAD 요청을 막는 preload(stub-gdoc-fetch.ts)를 tsx 뒤에 건다. Windows 경로는 file URL로 넘긴다.
export const SEED_NODE_ARGS = ["--import", "tsx", "--import", pathToFileURL(join(import.meta.dirname, "stub-gdoc-fetch.ts")).href, "scripts/seed.ts"];
