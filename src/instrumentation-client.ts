// 브라우저에서 앱이 그려지기 전에 한 번 도는 코드. Next의 화면 이동 처리기보다 먼저 등록해야 하는 것만 둔다.
import { watchHistory } from "@/lib/leave-guard";

watchHistory();
