import { Readable } from "node:stream";
import JSZip from "jszip";
import { fileSize, openStored } from "@/modules/files/storage";
import type { ExportData, ExportImage } from "./export-data";

// 사진 원본 zip(이슈 112, ADR 0022 2절 '이슈 112' 판단). 파일은 하나씩 열어 JSZip의 스트리밍 생성으로 내보내므로 전체를 메모리에 모으지 않는다.
// 사진은 이미 압축돼 있어 STORE(무압축)이다. zip 안 이름은 xlsx 사진 셀의 문구와 같은 값(`ExportImage.path`)이다.

/** 내보낼 사진 전부(xlsx의 사진 셀과 1:1). */
export const exportImages = (data: ExportData): ExportImage[] => data.students.flatMap((s) => s.rows.flatMap((r) => Object.values(r.images).flat()));

/** 실제로 처음 읽을 때 파일을 여는 스트림: 사진이 수백 장이어도 열린 파일은 한 번에 하나다. */
function lazyStored(key: string): Readable {
  let source: Readable | undefined;
  return new Readable({
    read() {
      if (source) return void source.resume();
      source = openStored(key);
      source.on("data", (chunk) => {
        if (!this.push(chunk)) source?.pause();
      });
      source.on("end", () => this.push(null));
      source.on("error", (error) => this.destroy(error));
    },
    destroy(error, callback) {
      source?.destroy();
      callback(error);
    },
  });
}

/** 디스크에 있는 사진만 zip 스트림으로 만든다. 디스크에 없는 파일은 건너뛰고 서버 로그에만 남긴다. 하나도 없으면 null. */
export async function openImageZip(data: ExportData): Promise<Readable | null> {
  const zip = new JSZip();
  const opened: Readable[] = [];
  let count = 0;
  for (const image of exportImages(data)) {
    try {
      await fileSize(image.storageKey);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      console.error("DB에는 있으나 디스크에 없는 저장 파일", image.storageKey);
      continue;
    }
    const source = lazyStored(image.storageKey);
    opened.push(source);
    zip.file(image.path, source, { binary: true });
    count++;
  }
  if (count === 0) return null;
  const out = zip.generateNodeStream({ streamFiles: true, compression: "STORE" }) as unknown as Readable; // 실제 객체는 Node Readable이다
  // 내려받기가 끊기거나 실패하면 아직 열려 있는 사진 파일을 모두 닫는다(파일 기술자 누수 방지)
  const closeAll = () => opened.forEach((s) => s.destroy());
  out.once("close", closeAll);
  out.once("error", closeAll);
  return out;
}
