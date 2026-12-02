// 시드용 작은 사진(png)을 코드로 만든다. 외부 파일 없이 서버의 사진 검사(매직바이트·확장자)를 통과하는 진짜 png이고, 한 장이 수 KB다.
// 학생·번호마다 색이 달라 화면에서 사진이 서로 구별된다.
import { deflateSync } from "node:zlib";

const WIDTH = 160;
const HEIGHT = 120;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** 사진 번호(seed)마다 다른 색의 비스듬한 줄무늬 png. */
export function makePhoto(seed: number): Buffer {
  const hue = (seed * 47) % 360;
  const [r, g, b] = hsl(hue, 0.55, 0.62);
  const [r2, g2, b2] = hsl((hue + 40) % 360, 0.5, 0.82);
  const rows: Buffer[] = [];
  for (let y = 0; y < HEIGHT; y++) {
    const row = Buffer.alloc(1 + WIDTH * 3); // 첫 바이트는 필터 종류(0: 없음)
    for (let x = 0; x < WIDTH; x++) {
      const stripe = Math.floor((x + y) / 12) % 2 === 0;
      const edge = x < 3 || y < 3 || x >= WIDTH - 3 || y >= HEIGHT - 3;
      const [pr, pg, pb] = edge ? [60, 60, 70] : stripe ? [r, g, b] : [r2, g2, b2];
      row.set([pr, pg, pb], 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8비트, 트루컬러, 기본 압축·필터·비인터레이스
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}
