import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * `next build`는 루트의 `.env`·`.env.production` 같은 파일을 `.next/standalone/`에 복사하고, standalone `server.js`는 chdir한 뒤 그 파일을 다시 읽어
 * 환경에 없는 키(ANTHROPIC_API_KEY 등)를 채운다. 같은 LAN의 다른 기기가 접속하는 실기기 확인 장치(scripts/device-rig.ts)는 앱을 띄우기 직전에 이 파일들을 지운다.
 * E2E와 운영 이미지(.dockerignore가 .env를 뺀다)에는 이 파일이 필요 없다. 지운 파일 이름을 돌려준다.
 */
export function removeStandaloneEnvFiles(standaloneDir: string): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(standaloneDir)) {
    if (name === ".env" || name.startsWith(".env.")) {
      rmSync(join(standaloneDir, name), { force: true });
      removed.push(name);
    }
  }
  return removed;
}
