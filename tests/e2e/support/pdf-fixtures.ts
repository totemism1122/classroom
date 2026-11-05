// 화면 시험용 pdf를 직접 만든다. xref 위치를 계산한 올바른 파일이고, 업로드 검사는 첫 5바이트(%PDF-)만 본다.

/** 객체 본문들(1번부터)로 pdf 바이트를 만든다. 1번은 Catalog여야 한다. */
function assemble(objects: string[]): Buffer {
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const stream = (content: string) => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;

/** 내용이 있는(검은 사각형) 200×280 쪽 count개짜리 pdf. */
export function pdfWithPages(count: number): Buffer {
  const kids = Array.from({ length: count }, (_, i) => `${3 + 2 * i} 0 R`).join(" ");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${kids}] /Count ${count} >>`];
  for (let i = 0; i < count; i++) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 280] /Contents ${4 + 2 * i} 0 R /Resources << >> >>`);
    objects.push(stream("0 0 0 rg 20 20 160 240 re f"));
  }
  return assemble(objects);
}

/**
 * 글꼴을 내장하지 않고 predefined CMap(UniKS-UCS2-H, Adobe-Korea1)만 가리키는 한글 문서 방식의 pdf. 글자는 UCS-2 16진수로 쓴 "ABC"(+한글 "한글")이다.
 * 이 CMap 파일을 서빙하지 않으면 PDF.js는 이 글꼴을 오류 글꼴로 바꾸어 글자가 그려지지 않는다.
 */
export function pdfWithKoreanCMapFont(): Buffer {
  return assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 250] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    stream("BT /F1 120 Tf 0 0 0 rg 20 100 Td <004100420043> Tj ET BT /F1 40 Tf 20 30 Td <D55CAE00> Tj ET"),
    "<< /Type /Font /Subtype /Type0 /BaseFont /HYSMyeongJo-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [6 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYSMyeongJo-Medium /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> /FontDescriptor 7 0 R /DW 1000 >>",
    "<< /Type /FontDescriptor /FontName /HYSMyeongJo-Medium /Flags 6 /FontBBox [0 -148 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -148 /CapHeight 880 /StemV 80 >>",
  ]);
}
