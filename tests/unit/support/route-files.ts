import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// route.ts를 훑는 정적 시험들(api-guards-static, entry-write-open-static)이 같이 쓰는 경로 규칙.

// 경로 판정 전에 URL에 나타나지 않는 route group `(x)`와 parallel route `@x` 폴더는 걷어 낸다.
// intercepting 폴더 `(.)x`·`(..)x`·`(...)x`는 접두만 떼고 x로 본다(courses 앞에 붙어도 courses다).
export const urlSegments = (route: string) =>
  route
    .split("/")
    .map((seg) => seg.replace(/^\(\.{1,3}\)/, ""))
    .filter((seg) => seg !== "" && !/^\(.*\)$/.test(seg) && !seg.startsWith("@"));

/** api/admin/** 와 admin/** (화면 폴더 아래의 route handler)는 교사 전용 경로다. */
export const isAdminRoute = (route: string) => {
  const [first, second] = urlSegments(route);
  return first === "admin" || (first === "api" && second === "admin");
};

export const ROUTE_FILE = /^route\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

export function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return ROUTE_FILE.test(name) ? [path] : [];
  });
}
