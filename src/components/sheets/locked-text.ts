import { formatSeoulDateTime } from "@/lib/format";
import type { Confirmed } from "@/modules/sheets/client/autosave";

/** 잠긴 표의 안내. 제출한 표(채점 뒤 포함)는 서버가 적은 마지막 제출 시각(서울)을 함께 보인다(이슈 271). */
export function lockedText(entry: Pick<Confirmed, "status" | "submittedAt">, message: string | null): string {
  const at = entry.submittedAt ? `제출 완료 ${formatSeoulDateTime(entry.submittedAt).slice(5)}. ` : null;
  if (entry.status === "submitted") return `${at ?? "제출했습니다. "}선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.`;
  if (entry.status === "graded") return `${at ?? ""}채점이 끝난 기록입니다. 고칠 수 없습니다.`;
  return message ?? "지금은 고칠 수 없습니다.";
}
