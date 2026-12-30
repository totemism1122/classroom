import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * 로그인 화면이 열리면 화면 캐시를 버린다(이슈 292). 앞사람의 세션이 끝나 화면 안 이동으로 여기 왔다면, 누가 들어가기 전에도
 * 뒤로 가기에 앞사람의 이름·글이 캐시에서 보인다. router.refresh()는 입력하던 값과 화면 상태를 남기고 캐시만 버려, 다시 가면 서버에 묻는다.
 */
export function useDropScreenCache(): void {
  const router = useRouter();
  useEffect(() => router.refresh(), [router]);
}
