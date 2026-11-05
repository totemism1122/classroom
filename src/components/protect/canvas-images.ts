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

/** 서버가 만든 그림 주소(`/api/…`)만 받는다. 그 밖의 주소(다른 출처·`//host`·스킴)는 그리지 않는다. */
const isApiPath = (src: string) => /^\/api\/[^/]/.test(src);

/** 그림을 받아 canvas에 그린다. 실패(받지 못함·형식 오류)는 던진다. */
export async function drawIntoCanvas({ canvas, src }: PendingCanvas, signal: AbortSignal): Promise<void> {
  if (!isApiPath(src)) throw new Error("허용되지 않은 그림 주소");
  const response = await fetch(src, { credentials: "same-origin", signal });
  if (!response.ok) throw new Error(`그림 응답 ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  try {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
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
