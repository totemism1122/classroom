/** 제출 확인창의 말. 교사 문구(ADR 0036)가 있으면 맨 위에 오고 고정 안내는 늘 남는다. 제출로 빠지는 것(올라가는 중인 사진, 다른 탭에 남은 글)이 있으면 같은 창에서 알리고 한 번만 묻는다. */
export function submitQuestion({ message, uploading, elsewhere }: { message?: string; uploading: boolean; elsewhere: boolean }): string {
  const notes = [
    uploading && "사진이 아직 올라가는 중입니다. 지금 제출하면 그 사진은 빠집니다.",
    elsewhere && "다른 탭에 저장하지 않은 글이 있습니다. 그대로 제출하면 그 글은 올라가지 않습니다.",
  ].filter((note) => note !== false);
  return [...(message ? [message] : []), "제출하면 선생님이 재작성을 허용하기 전에는 고칠 수 없습니다.", ...notes].join("\n\n") + " 제출할까요?";
}
