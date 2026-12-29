import { finished, Readable } from "node:stream";
import ExcelJS from "exceljs";
import { db } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { formatSeoulDateTime } from "@/lib/format";
import { now, today } from "@/lib/time";
import { XLSX_CONTENT_TYPE } from "@/lib/xlsx-type";
import { record } from "@/modules/audit";
import { bump, checkLocked, studentLimitTarget, type LimitRule } from "@/modules/auth/rate-limit";
import { invalid } from "@/modules/courses/input";
import { jsonNoStore } from "@/modules/courses/http";
import { downloadHeaders } from "./export-http";
import { openImageZip } from "./export-images";
import { columnHeader, setNote, setText, setValue, sheetNameFor } from "./export-xlsx";
import { loadMyWork, type MyWork } from "./student-export-data";
import { LIMITS } from "./types";

// 학생의 "내 작성 자료" 내려받기(ADR 0028 7절): 상한, xlsx, 사진 zip, 감사.

export const SELF_EXPORT_RULE: LimitRule = { max: 3, windowMs: 10 * 60_000, lockMs: 10 * 60_000 };
const GLOBAL_SLOTS = 2;
const busy = new Set<string>();

const busyError = () => new HttpError(429, "파일을 만드는 중입니다. 잠시 뒤에 다시 눌러 주세요.", "export_busy", { "Retry-After": "5" });
/** 학생당 1건, 프로세스 전체 2건(`?check=1`도 센다). 돌려준 함수로 해제한다(두 번 불러도 안전). */
function takeSlot(studentId: string): () => void {
  if (busy.has(studentId) || busy.size >= GLOBAL_SLOTS) throw busyError();
  busy.add(studentId);
  let held = true;
  return () => {
    if (held) busy.delete(studentId);
    held = false;
  };
}

const limitTargetOf = (studentId: string) => studentLimitTarget("student:self-export", studentId, SELF_EXPORT_RULE, "self-export");
async function assertNotLocked(studentId: string): Promise<void> {
  const lock = await checkLocked([limitTargetOf(studentId)], now());
  if (lock) throw tooMany(lock.retryAfterSeconds);
}
const tooMany = (seconds: number) => new HttpError(429, "내려받기는 10분에 3번까지입니다. 잠시 뒤에 다시 해 주세요.", "too_many_exports", { "Retry-After": String(seconds) });
async function takeTurn(studentId: string): Promise<void> {
  const [used] = await bump([limitTargetOf(studentId)], now());
  if (used.failCount <= SELF_EXPORT_RULE.max) return;
  const lock = await checkLocked([limitTargetOf(studentId)], now());
  throw tooMany(lock?.retryAfterSeconds ?? SELF_EXPORT_RULE.lockMs / 1000);
}

/** `?check=1`: 파일을 만들지 않고 내려받을 수 있는지만 답한다(화면이 오류를 문구로 보이려고 먼저 부른다). 횟수를 세지 않는다. */
function isCheck(url: URL): boolean {
  const params = [...url.searchParams];
  if (params.length === 0) return false;
  if (params.length !== 1 || params[0][0] !== "check" || params[0][1] !== "1") throw invalid("알 수 없는 옵션입니다.");
  return true;
}

const myImages = (work: MyWork) => work.sheets.flatMap((s) => s.rows.flatMap((r) => Object.values(r.images).flat()));

const CHAT_HEADERS = [
  { text: "강좌", width: 18 },
  { text: "대화", width: 6 },
  { text: "시각", width: 18 },
  { text: "누가", width: 6 },
  { text: "내용", width: 80 },
];
const INFO_ROWS = 6;

const cellCount = (work: MyWork) =>
  work.sheets.reduce((n, s) => n + INFO_ROWS + (s.rows.length + 1) * s.columns.length, 0) + work.chats.length * CHAT_HEADERS.length;

function assertSize(work: MyWork): void {
  if (cellCount(work) > LIMITS.exportCells) throw new HttpError(413, "내용이 많아 한 번에 내려받을 수 없습니다. 선생님께 알려 주세요.", "export_too_large");
}

function writeLine(sheet: ExcelJS.Worksheet, values: (string | number)[], bold = false): ExcelJS.Row {
  const row = sheet.addRow([]);
  values.forEach((value, i) => {
    const cell = row.getCell(i + 1);
    if (typeof value === "string") setText(cell, value);
    else cell.value = value;
    if (bold) cell.font = { bold: true };
  });
  return row;
}

async function buildXlsx(work: MyWork): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const used = new Set<string>();

  const info = workbook.addWorksheet(sheetNameFor("안내", used));
  info.columns = [{ width: 12 }, { width: 60 }];
  writeLine(info, ["번호", work.number]);
  writeLine(info, ["이름", work.name ?? ""]);
  writeLine(info, ["강좌", work.courseLabel]);
  writeLine(info, ["만든 시각", formatSeoulDateTime(now().toISOString())]);
  if (work.unpublished > 0) writeLine(info, ["알림", `게시를 내린 과제 ${work.unpublished}개는 빠졌습니다.`]);
  if (work.closed) writeLine(info, ["알림", "일부 수행평가는 지금은 닫혀 있어 빠졌습니다."]);
  writeLine(info, ["알림", "공용 기기에서는 내려받은 파일을 지우세요."]);

  for (const mySheet of work.sheets) {
    const sheet = workbook.addWorksheet(sheetNameFor(mySheet.title, used));
    const headers = mySheet.columns.map(columnHeader);
    sheet.columns = headers.map((h) => ({ width: Math.max(12, h.width) }));
    writeLine(sheet, ["과제", mySheet.title]);
    writeLine(sheet, ["강좌", mySheet.courseLabel]);
    writeLine(sheet, ["상태", mySheet.status]);
    writeLine(sheet, ["마지막 저장", mySheet.lastSavedAt ?? ""]);
    writeLine(sheet, ["제출", mySheet.submittedAt ?? ""]);
    writeLine(sheet, []);
    writeLine(sheet, headers.map((h) => h.text), true);
    for (const row of mySheet.rows) {
      const out = sheet.addRow([]);
      mySheet.columns.forEach((column, i) => {
        const cell = out.getCell(i + 1);
        setValue(cell, column, row.cells[column.key], row);
        setNote(cell, row.notes[column.key]);
      });
    }
  }

  if (work.chats.length > 0) {
    const sheet = workbook.addWorksheet(sheetNameFor("AI 대화", used), { views: [{ state: "frozen", ySplit: 1 }] });
    sheet.columns = CHAT_HEADERS.map((h) => ({ width: h.width }));
    writeLine(sheet, CHAT_HEADERS.map((h) => h.text), true);
    for (const chat of work.chats) writeLine(sheet, [chat.courseLabel, chat.thread, chat.at, chat.role === "user" ? "나" : "AI", chat.content]);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** 학생 행을 잠그고 남긴다. 읽는 사이 삭제가 끝났으면 내보내지 않고, 지운 id를 감사 기록에 되살리지 않는다(ADR 0028 5절). */
const audit = (studentId: string, courseId: string) =>
  db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM students WHERE id = ${studentId}::uuid FOR KEY SHARE`;
    if (rows.length === 0) throw new HttpError(401, "로그인이 필요합니다.");
    await record({ actorType: "student", actorId: studentId, courseId, action: "student.self_export" }, tx);
  });
const headersFor = (type: string, ext: string, suffix = "") => downloadHeaders(type, `내작성자료${suffix}_${today()}.${ext}`);

async function check(studentId: string, assertDownloadable: (work: MyWork) => void): Promise<Response> {
  const release = takeSlot(studentId);
  try {
    await assertNotLocked(studentId);
    assertDownloadable(await loadMyWork(studentId));
    return jsonNoStore({ ok: true });
  } finally {
    release();
  }
}

export async function myWorkXlsxResponse(studentId: string, courseId: string, url: URL): Promise<Response> {
  if (isCheck(url)) return check(studentId, assertSize);
  const release = takeSlot(studentId);
  try {
    await takeTurn(studentId);
    const work = await loadMyWork(studentId);
    assertSize(work);
    const bytes = await buildXlsx(work);
    await audit(studentId, courseId);
    return new Response(bytes as unknown as BodyInit, { headers: headersFor(XLSX_CONTENT_TYPE, "xlsx") });
  } finally {
    release();
  }
}

const noImages = (closed: boolean) =>
  new HttpError(404, closed ? "내려받을 사진이 없습니다. 지금 닫혀 있는 수행평가의 사진은 빠집니다." : "내려받을 사진이 없습니다.", "no_images");

export async function myPhotosZipResponse(studentId: string, courseId: string, url: URL): Promise<Response> {
  if (isCheck(url)) {
    return check(studentId, (work) => {
      if (myImages(work).length === 0) throw noImages(work.closed);
    });
  }
  const release = takeSlot(studentId);
  let zip: Readable | null = null;
  try {
    await takeTurn(studentId);
    const work = await loadMyWork(studentId);
    zip = await openImageZip(myImages(work));
    if (!zip) throw noImages(work.closed);
    await audit(studentId, courseId);
    finished(zip, release); // 다 보냈거나 연결이 끊기면 해제
    return new Response(Readable.toWeb(zip) as ReadableStream<Uint8Array>, { headers: headersFor("application/zip", "zip", "_사진") });
  } catch (error) {
    zip?.destroy();
    release();
    throw error;
  }
}
