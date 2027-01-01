"use client";

import { memo, useCallback, useLayoutEffect, useRef, type ChangeEvent, type ComponentProps, type RefObject } from "react";

// 사용자가 글을 쓰는 상자(이슈 241). 값이 같으면 부모가 다시 그려져도 textarea를 갱신하지 않는다.
//
// React는 textarea를 갱신할 때마다 화면의 글을 value로 되돌려 쓴다. 그런데 WebKit에서는 서버 답의 뒤처리(microtask)가 「글자는 상자에 들어갔고
// React는 아직 모르는」 틈(input 사건의 첫 처리기가 끝난 자리)에서 돌 수 있다. 그때의 다시 그리기가 옛 value를 덮어 쓰면 방금 넣은 글자가 사라진다.
// 값이 정말로 바뀌면(충돌 병합, 다른 기기의 글 등) 지금처럼 갱신한다.
// 받는 속성을 좁혀 둔 것은 그릴 때마다 새로 만드는 처리기·객체가 섞이면 비교가 늘 달라져 이 보호가 풀리기 때문이다. 초점 사건은 감싼 요소에서 받는다.

type Props = Pick<ComponentProps<"textarea">, "id" | "rows" | "maxLength" | "readOnly" | "className" | "aria-label" | "aria-invalid"> & {
  ref?: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (text: string) => void;
};

const Textarea = memo(function Textarea(props: Omit<Props, "onChange"> & { onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void }) {
  return <textarea {...props} />;
});

export function SteadyTextarea({ onChange, ...props }: Props) {
  const latest = useRef(onChange);
  useLayoutEffect(() => {
    latest.current = onChange;
  });
  const handleChange = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => latest.current(event.target.value), []);
  return <Textarea {...props} onChange={handleChange} />;
}
