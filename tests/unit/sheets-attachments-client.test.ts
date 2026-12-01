import { describe, expect, it } from "vitest";
import { attachmentUrl, MAX_PHOTO_BYTES, preparePhoto } from "@/modules/sheets/client/attachments";

// 학생 사진 첨부의 고르기 전 검사(이슈 109). 판정은 서버이고 이 검사는 헛된 업로드를 줄이는 안내다.
const file = (name: string, type: string, size = 1000) => ({ name, type, size });

describe("preparePhoto", () => {
  it("png·jpeg·webp는 통과하고 이름의 확장자를 형식에 맞춘다(Safari가 JPEG로 바꾼 파일의 이름이 .HEIC로 남는 경우)", () => {
    expect(preparePhoto(file("a.png", "image/png"))).toEqual({ ok: true, name: "a.png" });
    expect(preparePhoto(file("IMG_0001.HEIC", "image/jpeg"))).toEqual({ ok: true, name: "IMG_0001.jpg" });
    expect(preparePhoto(file("photo", "image/webp"))).toEqual({ ok: true, name: "photo.webp" });
    expect(preparePhoto(file("내 사진.jpeg", "image/jpeg"))).toEqual({ ok: true, name: "내 사진.jpg" });
  });

  it("형식을 알 수 없으면(type이 빈 문자열) 이름 그대로 보내고 서버가 판정한다", () => {
    expect(preparePhoto(file("a.png", ""))).toEqual({ ok: true, name: "a.png" });
  });

  it("HEIC는 JPEG로 바꿔 올리라고 안내한다(type이 heic·heif이거나 형식 없이 이름만 heic)", () => {
    for (const f of [file("a.heic", "image/heic"), file("a.heif", "image/heif"), file("a.HEIC", "")]) {
      const result = preparePhoto(f);
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toContain("JPEG로 바꿔 올려 주세요");
    }
  });

  it("5MB를 넘거나 비어 있거나 사진이 아닌 형식은 올리지 않는다", () => {
    expect(preparePhoto(file("a.jpg", "image/jpeg", MAX_PHOTO_BYTES))).toMatchObject({ ok: true });
    expect(preparePhoto(file("a.jpg", "image/jpeg", MAX_PHOTO_BYTES + 1))).toMatchObject({ ok: false, message: expect.stringContaining("5MB") });
    expect(preparePhoto(file("a.jpg", "image/jpeg", 0))).toMatchObject({ ok: false });
    expect(preparePhoto(file("a.gif", "image/gif"))).toMatchObject({ ok: false, message: expect.stringContaining("JPEG·PNG·WebP") });
    expect(preparePhoto(file("a.pdf", "application/pdf"))).toMatchObject({ ok: false });
  });
});

describe("attachmentUrl", () => {
  it("엔트리 아래 첨부 읽기 경로다", () => {
    expect(attachmentUrl("c", "e", "a")).toBe("/api/courses/c/entries/e/attachments/a");
  });
});
