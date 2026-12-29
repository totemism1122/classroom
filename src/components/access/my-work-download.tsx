"use client";

import { Download } from "lucide-react";
import { useRef, useState, type MouseEvent } from "react";
import { getJson } from "@/lib/api-client";
import { useHydrated } from "@/lib/use-hydrated";

// 학생 본인의 "내 작성 자료" 내려받기(ADR 0028 7절). 링크는 서버가 파일로 답하는 GET이다. 누르면 먼저 ?check=1로 확인해 거절 이유를 문구로 보인다.

const BUTTON = "inline-flex min-h-touch items-center gap-2 rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft";

export function MyWorkDownload({ courseId }: { courseId: string }) {
  const hydrated = useHydrated();
  const [error, setError] = useState<string | null>(null);
  const pass = useRef(false);
  const onClick = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (pass.current) {
      pass.current = false;
      return;
    }
    event.preventDefault();
    const link = event.currentTarget;
    setError(null);
    const res = await getJson(`${link.getAttribute("href")}?check=1`);
    if (!res.ok) return setError(res.message ?? (res.status === 401 ? "로그인이 풀렸습니다. 다시 로그인해 주세요." : "내려받지 못했습니다. 잠시 뒤 다시 시도해 주세요."));
    pass.current = true;
    link.click(); // 확인을 통과했으니 이 링크의 원래 동작(내려받기)을 한 번 더 한다
  };
  const links = [
    { href: `/api/courses/${courseId}/my-work.xlsx`, label: "내 작성 자료 내려받기" },
    { href: `/api/courses/${courseId}/my-work-photos.zip`, label: "내 작성 사진 내려받기" },
  ];

  return (
    <section aria-labelledby="my-work-heading" className="mt-6 rounded border border-line bg-bg p-4">
      <h2 id="my-work-heading" className="text-lg font-semibold">
        내 작성 자료
      </h2>
      <p className="mt-1 text-head font-normal text-fg-muted">내가 작성한 표, AI 대화, 올린 사진을 받습니다. 공용 기기에서는 내려받은 파일을 지우세요.</p>
      <div className="mt-3 flex flex-wrap gap-3">
        {links.map(({ href, label }) => (
          <a key={href} href={href} download aria-disabled={!hydrated} className={BUTTON} onClick={(event) => void onClick(event)}>
            <Download aria-hidden className="size-5" />
            {label}
          </a>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-danger">
          {error}
        </p>
      )}
    </section>
  );
}
