import { ShieldAlert } from "lucide-react";
import Link from "next/link";

// 403 안내 화면(ADR 0016): 교사 세션은 있지만 이 화면의 권한이 없을 때(남의 강좌 주소, owner가 아닌 교사의 교사 계정 주소).
// 로그인 화면으로 보내지 않는다. 그 강좌나 화면이 있는지 없는지는 알려 주지 않는다.
export default function Forbidden() {
  return (
    <>
      <h1 className="flex items-center gap-2 text-2xl font-semibold">
        <ShieldAlert aria-hidden className="size-7 text-danger" />
        접근 권한이 없습니다
      </h1>
      <p className="mt-2 text-fg-muted">이 화면을 볼 수 있는 권한이 없습니다. 내가 맡은 강좌와 내 권한으로 열 수 있는 화면만 볼 수 있습니다.</p>
      <p className="mt-6">
        <Link href="/admin/courses" className="inline-flex min-h-touch items-center rounded border border-line-strong bg-bg px-4 hover:bg-accent-soft">
          내 강좌로 가기
        </Link>
      </p>
    </>
  );
}
