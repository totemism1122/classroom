import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentUrl, MAX_PHOTO_BYTES, preparePhoto, uploadAttachment } from "@/modules/sheets/client/attachments";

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

describe("uploadAttachment: 서버가 바쁠 때 다시 시도(ADR 0031)", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** 차례대로 답하는 XMLHttpRequest. 돌려주는 값은 보낸 횟수다. */
  function answering(...replies: [number, string?][]) {
    const sent = { count: 0 };
    vi.stubGlobal(
      "XMLHttpRequest",
      class {
        upload = {};
        status = 0;
        responseText = "";
        onload: () => void = () => undefined;
        open() {}
        setRequestHeader() {}
        send() {
          const [status, code] = replies[Math.min(sent.count++, replies.length - 1)];
          this.status = status;
          this.responseText = JSON.stringify(status === 201 ? { attachment: { id: "a1" } } : { error: { code, message: "잠시 뒤에 다시 올려 주세요." } });
          queueMicrotask(() => this.onload());
        }
      },
    );
    return sent;
  }
  const send = () => {
    const waits: number[] = [];
    const waiting: boolean[] = [];
    const result = uploadAttachment({ path: "/p", studentId: "s", column: "photo", row: "r1", name: "a.jpg", file: new Blob(["x"]), onWaiting: (value) => waiting.push(value) }, async (ms) => void waits.push(ms));
    return { result, waits, waiting };
  };

  it("upload_busy면 몇 초 뒤 다시 보내 성공한다", async () => {
    const sent = answering([429, "upload_busy"], [201]);
    const { result, waits, waiting } = send();
    expect(await result).toMatchObject({ kind: "ok" });
    expect(sent.count).toBe(2);
    expect(waits).toEqual([3000]);
    expect(waiting).toEqual([true, false]); // 기다리는 동안 화면이 알 수 있다
  });

  it("423은 마감이 지난 것과 시간표가 닫힌 것을 구분해 알린다", async () => {
    answering([423, "deadline_passed"]);
    expect(await send().result).toMatchObject({ message: "과제 마감이 지났습니다." });
    answering([423, "closed"]);
    expect(await send().result).toMatchObject({ message: "지금은 작성할 수 있는 시간이 아닙니다." });
  });

  it("두 번 다시 시도해도 바쁘면 안내를 돌려준다", async () => {
    const sent = answering([429, "upload_busy"]);
    const { result, waits } = send();
    expect(await result).toMatchObject({ kind: "error", status: 429, message: "잠시 뒤에 다시 올려 주세요." });
    expect(sent.count).toBe(3);
    expect(waits).toEqual([3000, 6000]);
  });

  it("다른 429(분당 횟수·학생당 상한)와 408은 다시 보내지 않는다", async () => {
    for (const reply of [[429, "too_many_uploads"], [408, "upload_timeout"]] as [number, string][]) {
      const sent = answering(reply);
      expect(await send().result).toMatchObject({ kind: "error", status: reply[0] });
      expect(sent.count).toBe(1);
    }
  });
});

describe("uploadAttachment: 응답이 오지 않을 때", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("150초 시간 제한을 걸고, 넘으면 안내와 함께 끝난다(올리는 사진 수가 반드시 준다)", async () => {
    let timeout: number | undefined;
    vi.stubGlobal(
      "XMLHttpRequest",
      class {
        upload = {};
        timeout = 0;
        ontimeout: () => void = () => undefined;
        open() {}
        setRequestHeader() {}
        send() {
          timeout = this.timeout;
          queueMicrotask(() => this.ontimeout());
        }
      },
    );
    const result = await uploadAttachment({ path: "/p", studentId: "s", column: "photo", row: "r1", name: "a.jpg", file: new Blob(["x"]) });
    expect(timeout).toBe(150_000);
    expect(result).toMatchObject({ kind: "error", code: "timeout", message: expect.stringContaining("시간이 너무 오래 걸려") });
  }, 2_000);
});
