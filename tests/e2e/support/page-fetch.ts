import type { Page } from "@playwright/test";

// 페이지 안에서 fetch한다(브라우저가 쿠키를 저장·전송하는 경로를 그대로 타야 하므로 ctx.request를 쓰지 않는다. ADR 0011).
// 본문은 text()로 받은 뒤 여기서 파싱한다. JSON이 아닌 응답(프록시 502 등)이 오면 상태·헤더·본문 앞 200자를 오류에 싣는다.
export type PageFetchResult = {
  status: number;
  type: string | null;
  headers: Record<string, string>;
  body: unknown;
};

export async function pageFetch(page: Page, path: string, init: { method?: string; body?: unknown } = {}): Promise<PageFetchResult> {
  const raw = await page.evaluate(
    async ({ path, init }) => {
      const res = await fetch(path, {
        method: init.method,
        headers: init.body === undefined ? undefined : { "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text: await res.text() };
    },
    { path, init },
  );

  let body: unknown = null;
  if (raw.text !== "") {
    try {
      body = JSON.parse(raw.text);
    } catch {
      throw new Error(
        `${init.method ?? "GET"} ${path}: JSON이 아닌 응답 status=${raw.status} headers=${JSON.stringify(raw.headers)} body=${JSON.stringify(raw.text.slice(0, 200))}`,
      );
    }
  }
  return { status: raw.status, type: raw.headers["content-type"] ?? null, headers: raw.headers, body };
}
