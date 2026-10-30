import { encode } from "uqr";

// 클라이언트에서 그리는 QR 코드. 값(otpauth URI)은 이 컴포넌트 안에서 모듈 행렬로만 바뀌고 어디로도 전송·저장되지 않는다
// (외부 QR 서비스·이미지 URL 금지: URI에 TOTP 비밀이 들어 있다).
export function QrCode({ value, label }: { value: string; label: string }) {
  // 스캐너가 읽으려면 모듈 4칸의 여백(quiet zone)이 필요하다. border가 흰 여백을 만든다.
  const { size, data } = encode(value, { ecc: "M", border: 4 });
  let path = "";
  data.forEach((row, y) => {
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x++;
        continue;
      }
      let end = x;
      while (end < size && row[end]) end++;
      path += `M${x} ${y}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  });
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="size-56 shrink-0 rounded border border-line bg-white text-fg">
      <path d={path} fill="currentColor" />
    </svg>
  );
}
