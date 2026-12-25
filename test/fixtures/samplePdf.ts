/** A small, valid plain PDF used only for testing. Each page has a distinct ink color. */
export function samplePdf(pages = 3, mode?: 'script' | 'link'): Uint8Array<ArrayBuffer> {
  const firstExtra = 4 + pages * 2;
  const objects = [
    '<</Type /Catalog /Pages 2 0 R' + (mode === 'script' ? ` /OpenAction ${firstExtra} 0 R` : '') + '>>',
    `<</Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`,
    '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>'
  ];
  const colors = ['0 0 1', '0 .75 0', '1 0 0'];
  for (let i = 0; i < pages; i++) {
    objects.push(`<</Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources <</Font <</F1 3 0 R>>>> /Contents ${5 + 2 * i} 0 R` +
      (i === 0 && mode === 'link' ? ` /Annots [${firstExtra} 0 R]` : '') + '>>');
    const content = `q ${colors[i % colors.length]} rg 30 200 120 120 re f Q\nBT /F1 16 Tf 30 350 Td (Synthetic PDF page ${i + 1}) Tj ET\n`;
    objects.push(`<</Length ${content.length}>>\nstream\n${content}endstream`);
  }
  if (mode === 'script') objects.push('<</S /JavaScript /JS (void 0)>>');
  if (mode === 'link') objects.push('<</Type /Annot /Subtype /Link /Rect [30 200 150 320] /A <</S /URI /URI (https://example.invalid/ignored)>>>>');
  let text = '%PDF-1.7\n';
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(text.length);
    text += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const offset = text.length;
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map(n => n.toString().padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<</Size ${objects.length + 1} /Root 1 0 R>>\nstartxref\n${offset}\n%%EOF\n`;
  return new TextEncoder().encode(text);
}
