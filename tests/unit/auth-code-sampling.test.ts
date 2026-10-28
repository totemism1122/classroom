import { beforeEach, describe, expect, it, vi } from "vitest";

// CSPRNG 바이트를 주입해 거부 표집과 문자 매핑을 결정적으로 검증한다.
const queue: Buffer[] = [];
vi.mock("node:crypto", () => ({ randomBytes: vi.fn(() => queue.shift() ?? Buffer.alloc(0)) }));

import { CODE_ALPHABET, generateCode } from "@/modules/auth/code";

const at = (indexes: number[]) => indexes.map((i) => CODE_ALPHABET[i]).join("");

describe("generateCode 거부 표집 (바이트 주입)", () => {
  beforeEach(() => {
    queue.length = 0;
  });

  it("248~255는 버려지고 0·30·31·247만 문자로 바뀐다 (31은 0과 같은 문자)", () => {
    // 앞 8바이트(248~255)는 전부 버려지고, 뒤 8바이트는 모두 채택된다.
    queue.push(Buffer.from([248, 249, 250, 251, 252, 253, 254, 255, 0, 30, 31, 247, 1, 2, 3, 4]));
    expect(generateCode()).toBe(at([0, 30, 0, 30, 1, 2, 3, 4]));
  });

  it("한 번에 8자가 안 모이면 다시 뽑아 이어 붙인다", () => {
    queue.push(Buffer.from([255, 255, 255, 255, 255, 255, 255, 255, 248, 248, 248, 248, 248, 248, 0, 1]));
    queue.push(Buffer.from([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]));
    expect(generateCode()).toBe(at([0, 1, 2, 3, 4, 5, 6, 7]));
  });

  it("247이 마지막 채택 값이고 모든 채택 바이트가 알파벳 안으로 들어간다", () => {
    const accepted = Array.from({ length: 248 }, (_, i) => i);
    for (let n = 0; n < accepted.length; n += 8) {
      queue.push(Buffer.from([...accepted.slice(n, n + 8), 0, 0, 0, 0, 0, 0, 0, 0]));
      expect(generateCode()).toBe(at(accepted.slice(n, n + 8).map((b) => b % 31)));
    }
  });
});
