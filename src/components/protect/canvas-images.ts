// 문항 그림을 <img>가 아니라 <canvas>에 그린다(ADR 0018 6절·이력 #54): 길게 눌러 저장·우클릭 저장·끌어 놓기로 그림 파일을 얻는 길을 없앤다.
// 한계: 스크린샷은 못 막고, 개발자 도구의 네트워크 탭에서는 요청이 보인다.
// 서버가 낸 HTML은 RenderedHtml이 문서 밖에서 파싱하므로 <img>가 이 문서에 붙은 적이 없고(그림 요청도 없다), 그림 바이트는 같은 출처 fetch로 받는다.
// createImageBitmap으로 그리므로 객체 URL을 만들지 않는다(해제할 것이 없고 CSP img-src·connect-src 'self'를 그대로 쓴다).

export type PendingCanvas = { canvas: HTMLCanvasElement; src: string };

/** 문서 안의 <img>를 모두 <canvas role="img" aria-label=alt>로 바꾸고, 그릴 목록을 돌려준다. */
export function swapImagesForCanvas(doc: Document): PendingCanvas[] {
  return [...doc.querySelectorAll("img")].map((img) => {
    const canvas = doc.createElement("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", img.getAttribute("alt") ?? "");
    img.replaceWith(canvas);
    return { canvas, src: img.getAttribute("src") ?? "" };
  });
}

/** 서버가 마크다운의 그림을 바꿔 넣는 주소 모양(src/modules/problems/problems.ts의 학생 그림 주소) 하나만 받는다. */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const IMAGE_PATH = new RegExp(`^/api/courses/${UUID}/problems/${UUID}/images/${UUID}$`, "i");
export const isImagePath = (src: string): boolean => IMAGE_PATH.test(src);

/** iPad Safari의 canvas 면적 상한은 약 16.7M 픽셀이다. 긴 변을 이 값으로 줄여(비율 유지) 그린다. */
export const MAX_CANVAS_SIDE = 4096;

export function fitSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_CANVAS_SIDE / Math.max(width, height));
  return scale === 1 ? { width, height } : { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 그림을 받아 canvas에 그린다. 실패(허용 밖 주소·받지 못함·형식 오류·canvas를 못 씀)는 던진다. */
export async function drawIntoCanvas({ canvas, src }: PendingCanvas, signal: AbortSignal): Promise<void> {
  if (!isImagePath(src)) throw new Error("허용되지 않은 그림 주소");
  const response = await fetch(src, { credentials: "same-origin", signal });
  if (!response.ok) throw new Error(`그림 응답 ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const size = fitSize(bitmap.width, bitmap.height);
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas를 쓸 수 없음");
    context.drawImage(bitmap, 0, 0, size.width, size.height);
  } finally {
    bitmap.close();
  }
}

/** 그림을 못 받은 자리를 안내 글로 바꾼다. */
export function showImageError(canvas: HTMLCanvasElement): void {
  const note = canvas.ownerDocument.createElement("span");
  note.className = "text-fg-muted";
  note.textContent = "(그림을 불러오지 못했습니다)";
  canvas.replaceWith(note);
}
