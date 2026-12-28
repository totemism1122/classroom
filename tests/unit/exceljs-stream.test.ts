import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";

// exceljs 4.4.0은 unzipper ^0.10을 선언하지만 권고(GHSA-2756-j7rr-9464) 때문에 pnpm.overrides로 0.12를 쓴다.
// 우리 코드의 읽기(workbook.xlsx.load)는 jszip이고 unzipper를 쓰는 곳은 ExcelJS의 스트리밍 reader뿐이다. 그 경로가 새 버전에서도 도는지 본다.
// ExcelJS 4.4.0의 reader는 시트 항목이 workbook.xml보다 앞에 오면 unzipper 버전과 상관없이 간헐적으로 실패하므로, 시트를 뒤로 옮겨 다시 묶는다.
async function sheetsLast(bytes: Buffer): Promise<Buffer> {
  const source = await JSZip.loadAsync(bytes);
  const isSheet = (name: string) => name.startsWith("xl/worksheets/");
  const names = Object.keys(source.files).filter((name) => !source.files[name].dir);
  const target = new JSZip();
  for (const name of [...names.filter((n) => !isSheet(n)), ...names.filter(isSheet)]) target.file(name, await source.files[name].async("nodebuffer"), { createFolders: false });
  return target.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

describe("ExcelJS 스트리밍 reader(unzipper)", () => {
  it("만든 xlsx의 모든 시트 값을 읽는다", async () => {
    const source = new ExcelJS.Workbook();
    source.addWorksheet("명단").addRows([["번호", "이름"], [1, "김하늘"]]);
    source.addWorksheet("둘째").addRow(["끝"]);
    const bytes = await sheetsLast(Buffer.from(await source.xlsx.writeBuffer()));

    const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([bytes]), { sharedStrings: "cache", worksheets: "emit" });
    const values: unknown[] = [];
    for await (const sheet of reader) for await (const row of sheet) values.push((row.values as unknown[]).slice(1));

    expect(values).toEqual([["번호", "이름"], [1, "김하늘"], ["끝"]]);
  });
});
