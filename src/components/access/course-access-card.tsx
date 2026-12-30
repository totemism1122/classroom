"use client";

import { toSample, viewAt } from "@/lib/access-clock";
import { formatSeoulDateTime } from "@/lib/format";
import type { AccessTab } from "@/modules/access";
import type { StudentAccess } from "@/modules/access/settings";
import { useAccessPoll } from "./use-tab-access";

// 강좌 홈의 수업 시간 안내(이슈 145): 탭마다 지금 열려 있는지와 다음 경계를 서버 기준으로 보인다. 자료·문항은 시간 밖에도 읽을 수 있어(쓰기가 없다) 안내일 뿐이다.

const TABS: { tab: AccessTab; label: string }[] = [
  { tab: "materials", label: "수업자료" },
  { tab: "problems", label: "연습문제" },
  { tab: "portfolio", label: "포트폴리오" },
  { tab: "assessment", label: "수행평가" },
];
const TAB_KEYS = TABS.map((t) => t.tab);

const at = (ms: number) => formatSeoulDateTime(new Date(ms).toISOString());

/** initial은 서버가 화면과 함께 그린 값이다. 늦게 끼어들어 아래 누를 것을 밀지 않게 처음부터 보인다(이슈 322). */
export function CourseAccessCard({ courseId, initial }: { courseId: string; initial: StudentAccess }) {
  const poll = useAccessPoll(courseId, TAB_KEYS);
  const data = poll.data ?? initial;
  // 응답 전에는 받은 순간을 0으로 두고 같은 순간으로 판정한다: 서버의 now 그대로라 서버와 브라우저가 같은 글을 그린다.
  const receivedAtMs = poll.data ? poll.receivedAtMs : 0;
  const rows = TABS.map(({ tab, label }) => {
    const sample = toSample(data.now, data.tabs[tab], receivedAtMs);
    const view = sample ? viewAt(sample, receivedAtMs) : null;
    const timed = data.windows[tab].length > 0;
    if (!view || view.phase !== "closed") {
      const until = sample?.closesAtMs != null ? `${at(sample.closesAtMs)}까지` : timed ? "" : "시간 제한 없음";
      return { tab, label, open: true, text: `열림${until ? ` · ${until}` : ""}` };
    }
    return { tab, label, open: false, text: `닫힘${view.opensAtMs !== null ? ` · 다음 열림 ${at(view.opensAtMs)}` : ""}` };
  });
  return (
    <section aria-label="수업 시간 안내" data-testid="course-access" className="mt-6 rounded border border-line bg-bg-subtle p-4">
      <h2 className="font-semibold">수업 시간 안내</h2>
      <ul className="mt-2 flex flex-col gap-1 text-head font-normal text-fg-muted">
        {rows.map((row) => (
          <li key={row.tab} data-testid={`access-${row.tab}`} data-open={row.open}>
            {row.label}: <span className={row.open ? "text-fg" : "text-warning"}>{row.text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
