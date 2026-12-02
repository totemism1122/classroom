import { finished, Readable } from "node:stream";
import { HttpError } from "@/lib/errors";
import { seoulParts } from "@/lib/time";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { record } from "@/modules/audit";
import { invalid } from "@/modules/courses/input";
import { contentDisposition } from "@/modules/files/serve";
import { loadExport, type ExportData, type ExportOptions } from "./export-data";
import { openImageZip } from "./export-images";
import { buildExportXlsx } from "./export-xlsx";

// 내보내기 라우트의 공용 부분(이슈 112, ADR 0022 2절 '이슈 112' 판단): 쿼리 옵션, 응답 헤더, 교사당 동시 생성 제한, 감사.

type Kind = "xlsx" | "zip";
const busy = new Set<string>();

/** 교사당 종류별 한 건. 이미 만드는 중이면 429. 돌려준 함수로 해제한다(두 번 불러도 안전). */
function takeSlot(teacherId: string, kind: Kind): () => void {
  const slot = `${teacherId}:${kind}`;
  if (busy.has(slot)) throw new HttpError(429, "내보내기를 만드는 중입니다. 끝난 뒤 다시 눌러 주세요.", "export_busy", { "Retry-After": "5" });
  busy.add(slot);
  return () => void busy.delete(slot);
}

const FLAG = /^[01]$/;
function flag(url: URL, name: string): boolean | null {
  const value = url.searchParams.get(name);
  if (value === null) return null;
  if (!FLAG.test(value)) throw invalid(`${name}은 0 또는 1이어야 합니다.`);
  return value === "1";
}
function onlyParams(url: URL, allowed: string[]): void {
  for (const name of url.searchParams.keys()) if (!allowed.includes(name)) throw invalid(`알 수 없는 옵션입니다: ${name}`);
}

export function parseXlsxOptions(url: URL): Omit<ExportOptions, "teacherColumns"> & { teacherColumns: boolean | null } {
  onlyParams(url, ["layout", "teacherColumns", "hidden"]);
  const layout = url.searchParams.get("layout") ?? "single";
  if (layout !== "single" && layout !== "perStudent") throw invalid("layout은 single 또는 perStudent여야 합니다.");
  return { layout, teacherColumns: flag(url, "teacherColumns"), hidden: flag(url, "hidden") ?? false };
}

export function parseZipOptions(url: URL): Omit<ExportOptions, "teacherColumns"> & { teacherColumns: boolean | null } {
  onlyParams(url, ["hidden"]);
  return { layout: "single", teacherColumns: false, hidden: flag(url, "hidden") ?? false };
}

const fileName = (data: ExportData, suffix: string, ext: string) => `${data.courseLabel}_${data.templateTitle}${suffix}_${seoulParts().date}.${ext}`;

/** 개인정보가 담긴 파일이 나가므로 남긴다(학생 정보 없이 템플릿 id와 옵션만). */
const audit = (teacherId: string, courseId: string, templateId: string, action: "sheet.export" | "sheet.export_images", options: ExportOptions) =>
  record({ actorType: "teacher", actorId: teacherId, courseId, action, target: templateId, meta: { layout: options.layout, teacherColumns: options.teacherColumns, hidden: options.hidden } });

const downloadHeaders = (type: string, name: string) => ({
  "Content-Type": type,
  "Content-Disposition": contentDisposition(false, name),
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
});

export async function xlsxResponse(teacherId: string, courseId: string, templateId: string, url: URL): Promise<Response> {
  const options = parseXlsxOptions(url);
  const release = takeSlot(teacherId, "xlsx");
  try {
    const data = await loadExport(teacherId, courseId, templateId, options);
    const bytes = await buildExportXlsx(data);
    await audit(teacherId, courseId, templateId, "sheet.export", data.options);
    return new Response(new Uint8Array(bytes), { headers: downloadHeaders(XLSX_CONTENT_TYPE, fileName(data, "", "xlsx")) });
  } finally {
    release();
  }
}

export async function imagesZipResponse(teacherId: string, courseId: string, templateId: string, url: URL): Promise<Response> {
  const options = parseZipOptions(url);
  const release = takeSlot(teacherId, "zip");
  let zip: Readable | null = null;
  try {
    const data = await loadExport(teacherId, courseId, templateId, options);
    zip = await openImageZip(data);
    if (!zip) throw new HttpError(404, "내보낼 사진이 없습니다.", "no_images");
    await audit(teacherId, courseId, templateId, "sheet.export_images", data.options);
    finished(zip, release); // 다 보냈거나 연결이 끊기면 해제
    return new Response(Readable.toWeb(zip) as ReadableStream<Uint8Array>, { headers: downloadHeaders("application/zip", fileName(data, "_사진", "zip")) });
  } catch (error) {
    zip?.destroy();
    release();
    throw error;
  }
}
