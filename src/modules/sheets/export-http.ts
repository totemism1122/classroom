import { finished, Readable } from "node:stream";
import { HttpError } from "@/lib/errors";
import { seoulParts } from "@/lib/time";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { record } from "@/modules/audit";
import { invalid } from "@/modules/courses/input";
import { contentDisposition } from "@/modules/files/serve";
import { loadExport, type ExportData, type ExportOptions } from "./export-data";
import { exportImages, openImageZip } from "./export-images";
import { jsonNoStore } from "@/modules/courses/http";
import { assertExportSize, buildExportXlsx } from "./export-xlsx";

// 내보내기 라우트의 공용 부분(이슈 112, ADR 0022 2절 '이슈 112' 판단): 쿼리 옵션, 응답 헤더, 교사당 동시 생성 제한, 감사.

type Kind = "xlsx" | "zip";
const busy = new Set<string>();

const busyError = () => new HttpError(429, "내보내기를 만드는 중입니다. 끝난 뒤 다시 눌러 주세요.", "export_busy", { "Retry-After": "5" });

/** 교사당 종류별 한 건(`?check=1`도 센다). 이미 만드는 중이면 429. 돌려준 함수로 해제한다(두 번 불러도 안전). */
function takeSlot(teacherId: string, kind: Kind): () => void {
  const slot = `${teacherId}:${kind}`;
  if (busy.has(slot)) throw busyError();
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
  for (const name of new Set(url.searchParams.keys())) {
    if (!allowed.includes(name)) throw invalid(`알 수 없는 옵션입니다: ${name}`);
    if (url.searchParams.getAll(name).length > 1) throw invalid(`옵션이 겹쳤습니다: ${name}`);
  }
}
/** `?check=1`: 파일을 만들지 않고 내려받을 수 있는지만 JSON으로 답한다(화면이 오류를 문구로 보이려고 먼저 부른다). */
const isCheck = (url: URL) => flag(url, "check") === true;

async function check(teacherId: string, kind: Kind, assertDownloadable: () => Promise<void>): Promise<Response> {
  const release = takeSlot(teacherId, kind);
  try {
    await assertDownloadable();
    return jsonNoStore({ ok: true });
  } finally {
    release();
  }
}

export function parseXlsxOptions(url: URL): Omit<ExportOptions, "teacherColumns"> & { teacherColumns: boolean | null } {
  onlyParams(url, ["layout", "teacherColumns", "hidden", "check"]);
  const layout = url.searchParams.get("layout") ?? "single";
  if (layout !== "single" && layout !== "perStudent") throw invalid("layout은 single 또는 perStudent여야 합니다.");
  return { layout, teacherColumns: flag(url, "teacherColumns"), hidden: flag(url, "hidden") ?? false };
}

export function parseZipOptions(url: URL): Omit<ExportOptions, "teacherColumns"> & { teacherColumns: boolean | null } {
  onlyParams(url, ["hidden", "check"]);
  return { layout: "single", teacherColumns: false, hidden: flag(url, "hidden") ?? false };
}

const FILE_NAME_MAX = 150;
/** 긴 제목은 제목 쪽을 먼저 자른다(날짜·확장자가 남도록). */
function fileName(data: ExportData, suffix: string, ext: string): string {
  const tail = `${suffix}_${seoulParts().date}.${ext}`;
  const head = Array.from(`${data.courseLabel}_${data.templateTitle}`);
  const room = Math.max(10, FILE_NAME_MAX - Array.from(tail).length);
  return `${head.slice(0, room).join("")}${tail}`;
}

/** 개인정보가 담긴 파일이 나가므로 남긴다(학생 정보 없이 템플릿 id와 옵션만). */
const audit = (teacherId: string, courseId: string, templateId: string, action: "sheet.export" | "sheet.export_images", meta: { layout?: string; teacherColumns?: boolean; hidden: boolean }) =>
  record({ actorType: "teacher", actorId: teacherId, courseId, action, target: templateId, meta });

export const downloadHeaders = (type: string, name: string) => ({
  "Content-Type": type,
  "Content-Disposition": contentDisposition(false, name),
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
});

export async function xlsxResponse(teacherId: string, courseId: string, templateId: string, url: URL): Promise<Response> {
  const options = parseXlsxOptions(url);
  if (isCheck(url)) return check(teacherId, "xlsx", async () => assertExportSize(await loadExport(teacherId, courseId, templateId, options)));
  const release = takeSlot(teacherId, "xlsx");
  try {
    const data = await loadExport(teacherId, courseId, templateId, options);
    assertExportSize(data);
    const bytes = await buildExportXlsx(data);
    await audit(teacherId, courseId, templateId, "sheet.export", { layout: data.options.layout, teacherColumns: data.options.teacherColumns, hidden: data.options.hidden });
    return new Response(bytes as unknown as BodyInit, { // Buffer는 그대로 본문이 된다(복사 없음)
      headers: downloadHeaders(XLSX_CONTENT_TYPE, fileName(data, "", "xlsx")) });
  } finally {
    release();
  }
}

const noImages = (onlyHidden = false) =>
  new HttpError(404, onlyHidden ? "삭제한 열에만 사진이 있습니다. '삭제한 열 포함'을 켜 주세요." : "표에 붙은 사진이 없습니다.", "no_images");

/** 내보낼 사진이 없을 때의 오류: 숨긴 열에만 사진이 있으면 그렇게 알린다. */
async function noImagesFor(teacherId: string, courseId: string, templateId: string, options: ReturnType<typeof parseZipOptions>): Promise<HttpError> {
  if (options.hidden) return noImages();
  return noImages(exportImages(await loadExport(teacherId, courseId, templateId, { ...options, hidden: true })).length > 0);
}

export async function imagesZipResponse(teacherId: string, courseId: string, templateId: string, url: URL): Promise<Response> {
  const options = parseZipOptions(url);
  if (isCheck(url)) {
    return check(teacherId, "zip", async () => {
      if (exportImages(await loadExport(teacherId, courseId, templateId, options)).length === 0) throw await noImagesFor(teacherId, courseId, templateId, options);
    });
  }
  const release = takeSlot(teacherId, "zip");
  let zip: Readable | null = null;
  try {
    const data = await loadExport(teacherId, courseId, templateId, options);
    zip = await openImageZip(exportImages(data));
    if (!zip) throw await noImagesFor(teacherId, courseId, templateId, options);
    await audit(teacherId, courseId, templateId, "sheet.export_images", { hidden: data.options.hidden });
    finished(zip, release); // 다 보냈거나 연결이 끊기면 해제
    return new Response(Readable.toWeb(zip) as ReadableStream<Uint8Array>, { headers: downloadHeaders("application/zip", fileName(data, "_사진", "zip")) });
  } catch (error) {
    zip?.destroy();
    release();
    throw error;
  }
}
