// AI 질문 응답(SSE)의 클라이언트 쪽 해석. 서버(src/app/api/courses/[courseId]/ai/ask)는 `data: <JSON>\n\n` 줄만 보낸다.
// 청크가 줄 중간에서 끊겨 올 수 있으므로 끝나지 않은 부분은 다음 청크까지 들고 있는다.

export type AskStreamEvent =
  | { type: "start"; threadId: string }
  | { type: "text"; text: string }
  | { type: "done" }
  | { type: "error"; code: string; message: string };

export function createSseParser(): (chunk: string) => AskStreamEvent[] {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    const parts = buffer.split("\n\n");
    buffer = parts.pop() ?? "";
    const events: AskStreamEvent[] = [];
    for (const part of parts) {
      if (!part.startsWith("data: ")) continue;
      try {
        events.push(JSON.parse(part.slice(6)) as AskStreamEvent);
      } catch {
        // 깨진 줄은 버린다
      }
    }
    return events;
  };
}
