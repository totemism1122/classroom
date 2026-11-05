import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CANVAS_SIDE, drawIntoCanvas, fitSize, isImagePath } from "@/components/protect/canvas-images";

// 문항 그림을 canvas에 그릴 때 받는 주소와 크기 상한(ADR 0018 이력 #54). 브라우저 없이 확인한다.
const UUID = "0b9d6f6e-3f1a-4a8e-9c1d-5b7a2e4f8c10";
const OK = `/api/courses/${UUID}/problems/${UUID}/images/${UUID}`;

afterEach(() => vi.unstubAllGlobals());

describe("isImagePath", () => {
  it("서버가 치환하는 학생 그림 주소 모양 하나만 받는다", () => {
    expect(isImagePath(OK)).toBe(true);
  });

  it("외부 주소·다른 /api 경로·data:·blob:·상대 경로·쿼리·뒤에 붙은 글자는 받지 않는다", () => {
    for (const src of [
      "",
      "https://evil.test/x.png",
      "//evil.test/api/courses",
      `//evil.test${OK}`,
      "/api/me",
      "/api/health",
      `/api/admin/problems/${UUID}/images/${UUID}`,
      `/api/courses/${UUID}/files/${UUID}`,
      `/api/courses/${UUID}/problems/${UUID}/answer`,
      `${OK}?x=1`,
      `${OK}/`,
      `${OK}x`,
      `/api/courses/not-a-uuid/problems/${UUID}/images/${UUID}`,
      "data:image/png;base64,AAAA",
      "blob:https://localhost/abc",
      "javascript:alert(1)",
      OK.slice(1),
    ]) {
      expect(isImagePath(src), src).toBe(false);
    }
  });
});

describe("drawIntoCanvas", () => {
  it("허용되지 않는 주소는 fetch하지 않고 던진다", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    for (const src of ["https://evil.test/x.png", "/api/me", "data:image/png;base64,AAAA", "blob:https://localhost/abc", `${OK}?x=1`]) {
      await expect(drawIntoCanvas({ canvas: {} as HTMLCanvasElement, src }, controller.signal), src).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("허용된 주소는 같은 출처 쿠키로 fetch하고, 응답이 오류면 던진다", async () => {
    const fetchMock = vi.fn(async () => new Response("no", { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    await expect(drawIntoCanvas({ canvas: {} as HTMLCanvasElement, src: OK }, controller.signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(OK, { credentials: "same-origin", signal: controller.signal });
  });
});

describe("fitSize", () => {
  it("상한 이하는 그대로, 넘으면 긴 변을 상한으로 비율을 유지해 줄인다", () => {
    expect(MAX_CANVAS_SIDE).toBe(4096);
    expect(fitSize(64, 32)).toEqual({ width: 64, height: 32 });
    expect(fitSize(4096, 4096)).toEqual({ width: 4096, height: 4096 });
    expect(fitSize(8192, 4096)).toEqual({ width: 4096, height: 2048 });
    expect(fitSize(5000, 20)).toEqual({ width: 4096, height: 16 });
    expect(fitSize(10, 40_000)).toEqual({ width: 1, height: 4096 });
  });

  it("줄인 결과의 면적은 iPad canvas 상한(약 16.7M 픽셀) 이하다", () => {
    const { width, height } = fitSize(30_000, 30_000);
    expect(width * height).toBeLessThanOrEqual(16_777_216);
  });
});
