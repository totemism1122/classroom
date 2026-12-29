import Link from "next/link";

/** 개인정보 처리 안내(/privacy)로 가는 링크. 학생 로그인 화면과 강좌 홈이 쓴다. */
export function PrivacyLink() {
  return (
    <p className="mt-4">
      <Link href="/privacy" className="inline-flex min-h-touch items-center text-head font-normal text-fg-muted underline print:hidden">
        개인정보 처리 안내
      </Link>
    </p>
  );
}
