// AI 질문 응답(SSE)의 클라이언트 쪽 해석. 서버(src/app/api/courses/[courseId]/ai/ask)는 `data: <JSON>\n\n` 줄만 보낸다.
// 청크가 줄 중간에서 끊겨 올 수 있으므로 끝나지 않은 부분은 다음 청크까지 들고 있는다.

export type AskStreamEvent =
  | { type: "text"; text: string }
  | { type: "done"; threadId: string }
  | { type: "error"; code: string; message: string; threadId?: string };

/**
 * 이어 갈 스레드 id는 서버가 기록을 끝낸 뒤 알려 준 것만 쓴다(done, 또는 질문이 기록된 error).
 * 기록되지 않은 질문의 id를 쓰면 다음 질문이 403이 된다.
 */
export function threadIdOf(event: AskStreamEvent): string | null {
  return (event.type === "done" || event.type === "error") && event.threadId ? event.threadId : null;
}

/** 연결이 끊긴 뒤 기록에서 이 질문을 찾았을 때의 안내. 답 없이 질문만 남는 경우가 있다(이슈 253). */
export function savedNotice(messages: { role: "user" | "assistant" }[]): string {
  return messages.at(-1)?.role === "user" ? "연결이 끊겼습니다. 질문은 기록되었지만 답은 받지 못했습니다." : "연결이 끊겼지만 질문과 답은 저장되었습니다.";
}

const BLOCKED_TEXT = {
  monthly_budget: "이번 달 학교 AI 사용량을 모두 써서 질문할 수 없어요. 다음 달에 다시 열립니다.",
  daily_cap: "오늘 학교 전체 AI 사용량을 모두 썼어요. 내일 다시 질문해 주세요.",
  no_school_days: "이번 달에 남은 수업일이 없어 AI 질문을 받지 않아요.",
};

/** 질문 창의 남은 횟수 줄(이슈 270). 학교 쪽 까닭으로 막혔으면 횟수가 남아도 그 까닭을 말한다. */
export function quotaText({ remaining, blocked }: { remaining: number; blocked: keyof typeof BLOCKED_TEXT | null }): string {
  if (blocked) return BLOCKED_TEXT[blocked];
  return remaining > 0 ? `오늘 ${remaining}번 남음` : "오늘 질문 횟수를 모두 썼어요. 내일 다시 질문해 주세요.";
}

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
