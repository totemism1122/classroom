// 같은 브라우저의 다른 탭에 "이 학생의 이 표 내용이 바뀌었을 수 있다"를 알린다(BroadcastChannel, ADR 0037 6절).
// id만 보내고, 받은 표 화면은 서버에서 다시 읽는다. BroadcastChannel이 없는 브라우저에서는 아무 일도 하지 않는다.

const NAME = "classroom-entry";

type EntryChange = { studentId: string; templateId: string };

export function announceEntryChange(change: EntryChange): void {
  if (typeof BroadcastChannel === "undefined") return;
  try {
    const channel = new BroadcastChannel(NAME);
    channel.postMessage(change);
    channel.close();
  } catch {
    /* 알리지 못해도 새로 고치거나 다음 저장 때 보인다 */
  }
}

/** 이 학생·표가 바뀌었다는 알림을 받으면 부른다. 해제 함수를 돌려준다. */
export function onEntryChange({ studentId, templateId }: EntryChange, listener: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(NAME);
  channel.onmessage = (event: MessageEvent<EntryChange>) => {
    if (event.data?.studentId === studentId && event.data.templateId === templateId) listener();
  };
  return () => channel.close();
}
