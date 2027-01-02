"use client";

import { memo, type ChangeEvent, type ComponentProps } from "react";
import { useTextChange } from "./use-text-change";

// 사용자가 글·숫자를 쓰는 한 줄 입력란(이슈 241). 값이 같으면 input을 갱신하지 않는다(이유는 SteadyTextarea와 같다).
// 받는 속성을 좁혀 두었다. 키보드·붙여넣기 같은 사건은 감싼 요소에서 받는다.

type Props = Pick<ComponentProps<"input">, "type" | "inputMode" | "min" | "max" | "step" | "maxLength" | "required" | "placeholder" | "disabled" | "className" | "aria-label" | "aria-invalid"> & {
  "data-testid"?: string;
  value: string;
  onChange: (text: string) => void;
};

const Input = memo(function Input(props: Omit<Props, "onChange"> & { onChange: (event: ChangeEvent<HTMLInputElement>) => void }) {
  return <input {...props} />;
});

export function SteadyInput({ onChange, ...props }: Props) {
  const handleChange = useTextChange<HTMLInputElement>(onChange);
  return <Input {...props} onChange={handleChange} />;
}
