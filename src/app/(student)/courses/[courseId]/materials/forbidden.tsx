import { ShieldAlert } from "lucide-react";
import Link from "next/link";

// 403 안내 화면(이슈 #50): 로그인한 학생이 볼 수 없는 자료 주소(공개 전·없는 글·다른 강좌의 글)를 열었을 때.
// 글이 있는지 없는지는 알려 주지 않는다. 강좌 레이아웃 안에서 그려지므로 사이드바로 돌아갈 수 있다.
export default function Forbidden() {
  return (
    <>
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <ShieldAlert aria-hidden className="size-7 text-danger" />
        볼 수 없는 글입니다
      </h1>
      <p className="mt-2 text-fg-muted">이 글은 아직 공개되지 않았거나 볼 수 있는 권한이 없습니다. 수업자료 목록에서 열 수 있는 글을 골라 주세요.</p>
      <p className="mt-6">
        <Link href="../materials" className="inline-flex min-h-touch items-center justify-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft">
          수업자료 목록으로
        </Link>
      </p>
    </>
  );
}
