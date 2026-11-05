import type { ByteSource } from "./sniff";

// OLE(Compound File, hwp·구형 doc·xls가 쓰는 그릇)에서 이름이 같은 작은 스트림의 앞부분만 읽는다. 전체를 풀지 않고 필요한 섹터만 읽으며,
// 모든 오프셋·체인 길이를 파일 크기로 막아 깨진 파일이 무한 반복·큰 읽기를 만들지 못하게 한다. 해석할 수 없으면 null이다.
// hwp는 FileHeader 스트림(256바이트, 미니 스트림에 있다)이 "HWP Document File"로 시작한다. OLE 매직바이트만 보면 .doc·.xls도 .hwp로 통과하기 때문에 쓴다.

const MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;
const HEADER_SIZE = 512;
const DIFAT_IN_HEADER = 109;
// 체인 따라가기의 상한(섹터 수). 디렉터리와 미니 스트림 컨테이너 모두 정상 hwp는 수십 섹터이므로 여유 있게 둔다.
// 상한이 없으면 FAT가 자기 자신을 가리키는 파일이 5×10^8번 도는 루프를 만든다(업로드 한 건으로 이벤트 루프가 멈춘다).
const MAX_CHAIN_SECTORS = 4096;
const DIRECTORY_ENTRY = 128;
const TYPE_STREAM = 2;
const TYPE_ROOT = 5;

async function readExact(source: ByteSource, position: number, length: number): Promise<Buffer | null> {
  if (position < 0 || position + length > source.size) return null;
  const buffer = await source.read(position, length);
  return buffer.length === length ? buffer : null;
}

/** 이름이 streamName인 스트림의 앞 length바이트. 미니 스트림(4096바이트 미만)에 있는 스트림만 다룬다. */
export async function oleStreamHead(source: ByteSource, streamName: string, length: number): Promise<Buffer | null> {
  const header = await readExact(source, 0, HEADER_SIZE);
  if (!header || !MAGIC.every((byte, i) => header[i] === byte)) return null;
  if (header.readUInt16LE(0x1c) !== 0xfffe) return null;
  const sectorShift = header.readUInt16LE(0x1e);
  const miniShift = header.readUInt16LE(0x20);
  if ((sectorShift !== 9 && sectorShift !== 12) || miniShift !== 6) return null;
  const sectorSize = 1 << sectorShift;
  const entriesPerFatSector = sectorSize / 4;
  const fatSectorCount = header.readUInt32LE(0x2c);
  const firstDirectorySector = header.readUInt32LE(0x30);
  const miniCutoff = header.readUInt32LE(0x38);
  const difatSectorCount = header.readUInt32LE(0x48);
  const maxSectors = Math.floor(source.size / sectorSize);
  if (fatSectorCount === 0 || fatSectorCount > maxSectors || difatSectorCount > maxSectors) return null;
  const sectorPosition = (sector: number) => (sector + 1) * sectorSize;

  // FAT 섹터의 위치 목록: 헤더의 109칸, 모자라면 DIFAT 섹터 체인(마지막 칸은 다음 DIFAT 섹터)
  const fatSectors: number[] = [];
  for (let i = 0; i < Math.min(DIFAT_IN_HEADER, fatSectorCount); i++) fatSectors.push(header.readUInt32LE(0x4c + i * 4));
  let difat = header.readUInt32LE(0x44);
  for (let i = 0; i < difatSectorCount && fatSectors.length < fatSectorCount; i++) {
    if (difat === END_OF_CHAIN || difat === FREE) break;
    const sector = await readExact(source, sectorPosition(difat), sectorSize);
    if (!sector) return null;
    for (let j = 0; j < entriesPerFatSector - 1 && fatSectors.length < fatSectorCount; j++) fatSectors.push(sector.readUInt32LE(j * 4));
    difat = sector.readUInt32LE(sectorSize - 4);
  }

  const nextSector = async (sector: number): Promise<number | null> => {
    const fatSector = fatSectors[Math.floor(sector / entriesPerFatSector)];
    if (fatSector === undefined) return null;
    const entry = await readExact(source, sectorPosition(fatSector) + (sector % entriesPerFatSector) * 4, 4);
    return entry ? entry.readUInt32LE(0) : null;
  };

  // 디렉터리 섹터 체인을 읽는다
  const directory: Buffer[] = [];
  let sector = firstDirectorySector;
  for (let steps = 0; sector !== END_OF_CHAIN; steps++) {
    if (steps >= MAX_CHAIN_SECTORS || sector >= maxSectors) return null;
    const data = await readExact(source, sectorPosition(sector), sectorSize);
    if (!data) return null;
    directory.push(data);
    const next = await nextSector(sector);
    if (next === null) return null;
    sector = next;
  }
  const entries = Buffer.concat(directory);
  let root: { start: number; size: number } | undefined;
  let target: { start: number; size: number } | undefined;
  for (let offset = 0; offset + DIRECTORY_ENTRY <= entries.length; offset += DIRECTORY_ENTRY) {
    const type = entries[offset + 66];
    const nameBytes = entries.readUInt16LE(offset + 64);
    if (nameBytes < 2 || nameBytes > 64) continue;
    const name = entries.toString("utf16le", offset, offset + nameBytes - 2);
    if (type === TYPE_ROOT && !root) root = { start: entries.readUInt32LE(offset + 116), size: entries.readUInt32LE(offset + 120) };
    else if (type === TYPE_STREAM && name === streamName && !target) {
      target = { start: entries.readUInt32LE(offset + 116), size: entries.readUInt32LE(offset + 120) };
    }
  }
  if (!root || !target || target.size < length || target.size >= miniCutoff) return null;

  // 미니 스트림은 루트 항목의 섹터 체인이다. 스트림의 첫 미니 섹터(64바이트)가 그 안 어디에 있는지 계산해 해당 섹터만 읽는다.
  // 루프에 들어가기 전에 위치가 미니 스트림(루트 항목의 size) 안인지, 따라갈 걸음 수가 상한 안인지 본다.
  // 시작 위치가 터무니없이 멀면(0xFFFFFFF0 등) 체인을 따라갈 필요 없이 거절한다.
  const miniOffset = target.start * (1 << miniShift);
  if (miniOffset + length > root.size) return null;
  const steps = Math.floor(miniOffset / sectorSize);
  if (steps >= MAX_CHAIN_SECTORS || steps >= maxSectors) return null;
  let rootSector = root.start;
  for (let step = steps; step > 0; step--) {
    if (rootSector === END_OF_CHAIN || rootSector >= maxSectors) return null;
    const next = await nextSector(rootSector);
    if (next === null) return null;
    rootSector = next;
  }
  if (rootSector === END_OF_CHAIN || rootSector >= maxSectors) return null;
  const within = miniOffset % sectorSize;
  if (within + length > sectorSize) return null;
  return readExact(source, sectorPosition(rootSector) + within, length);
}
