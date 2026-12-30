// 같은 브라우저의 다른 탭에 "로그인·로그아웃이 있었다"를 알린다(BroadcastChannel). 세션 쿠키는 탭이 공유하므로
// 한 탭에서 학생이 바뀌면 다른 탭의 화면은 옛 학생의 것이다. 받은 탭은 새로 고침한다(저장기는 기기에 보관해 둔 변경을 잃지 않는다).
// 서버가 기대 학생 헤더로 섞임을 막으므로(ADR 0022 M1) 이것은 보조 수단이다. BroadcastChannel이 없는 브라우저에서는 아무 일도 하지 않는다.

const NAME = "classroom-session";
// 같은 탭의 다른 채널 객체도 메시지를 받으므로 보낸 탭을 구분한다(자기 탭은 새로 고치지 않는다).
const TAB_ID = Math.random().toString(36).slice(2);

type Message = { type: "session-changed"; from: string } | { type: "course-switched"; courseId: string; from: string };

function post(message: { type: "session-changed" } | { type: "course-switched"; courseId: string }): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(NAME);
    channel.postMessage({ ...message, from: TAB_ID });
    channel.close();
  } catch {
    /* 알리지 못해도 서버 검사가 막는다 */
  }
}

export const announceSessionChange = (): void => post({ type: "session-changed" });
/** 같은 학생이 묶인 다른 과목으로 바꿨다(ADR 0038 6절). */
export const announceCourseSwitch = (courseId: string): void => post({ type: "course-switched", courseId });

/** 다른 탭에서 로그인·로그아웃이 있으면 `onChanged`, 과목을 바꿨으면 `onSwitched`를 부른다. 해제 함수를 돌려준다. */
export function onSessionChange(onChanged: () => void, onSwitched: (courseId: string) => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(NAME);
  channel.onmessage = (event: MessageEvent<Message>) => {
    const message = event.data;
    if (message?.from === TAB_ID) return;
    if (message?.type === "course-switched") onSwitched(message.courseId);
    else onChanged();
  };
  return () => channel.close();
}
