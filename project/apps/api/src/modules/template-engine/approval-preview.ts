/**
 * "ONAY BEKLEYEN TASLAK": onaylanmamış belge metninin gerçek dosya düzeninde görülmesi (owner kararları 31.12.2026, sorular 11, 12-A, 43).
 * Her sayfada filigran ve üst bilgi vardır. Belge kaydı, hesap kaydı ve UYAP biçimi yoktur; alacaklının numarası maskeli yazılır.
 */
import * as AdmZip from 'adm-zip';
import { AlignmentType, Header, Paragraph, TextRun } from 'docx';
import type { TDocumentDefinitions } from 'pdfmake/interfaces';
import { TEMPLATE_PDF_FONT } from './template-pdf-fonts';

export const PREVIEW_MARK = 'ONAY BEKLEYEN TASLAK';
export const PREVIEW_NOTICE = `${PREVIEW_MARK} - icra dairesine ya da UYAP'a verilemez, borçluya gönderilemez`;

export function withPdfPreviewMark(definition: TDocumentDefinitions): TDocumentDefinitions {
  return {
    ...definition,
    watermark: { text: PREVIEW_MARK, color: '#C00000', opacity: 0.18, bold: true, font: TEMPLATE_PDF_FONT },
    header: { text: PREVIEW_NOTICE, color: '#C00000', bold: true, fontSize: 8, alignment: 'center', margin: [0, 6, 0, 0] },
  };
}

const HEADER_SLOT = 'FILIGRAN_YERI';

/** Word üst bilgisi; filigran `withWordWatermark` ile aynı üst bilgiye eklenir. */
export const previewWordHeader = (): { default: Header } => ({
  default: new Header({
    children: [
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: PREVIEW_NOTICE, bold: true, color: 'C00000', size: 16 }), new TextRun({ text: HEADER_SLOT })] }),
    ],
  }),
});

const WATERMARK =
  '<w:pict xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w10="urn:schemas-microsoft-com:office:word">' +
  '<v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e"><v:formulas><v:f eqn="sum #0 0 10800"/><v:f eqn="prod #0 2 1"/><v:f eqn="sum 21600 0 @1"/><v:f eqn="sum 0 0 @2"/><v:f eqn="sum 21600 0 @3"/><v:f eqn="if @0 @3 0"/><v:f eqn="if @0 21600 @1"/><v:f eqn="if @0 0 @2"/><v:f eqn="if @0 @4 21600"/></v:formulas><v:path textpathok="t" o:connecttype="rect"/><v:textpath on="t" fitshape="t"/></v:shapetype>' +
  '<v:shape id="OnayBekleyenTaslak" type="#_x0000_t136" style="position:absolute;margin-left:0;margin-top:0;width:520pt;height:70pt;rotation:315;z-index:-251658752;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" fillcolor="#e6b8b7" stroked="f">' +
  `<v:textpath style="font-family:&quot;Calibri&quot;;font-size:1pt" string="${PREVIEW_MARK}"/><w10:wrap anchorx="margin" anchory="margin"/></v:shape></w:pict>`;

export function withWordWatermark(document: Buffer): Buffer {
  const zip = new AdmZip(document);
  let placed = 0;
  for (const entry of zip.getEntries().filter(({ entryName }) => /^word\/header\d+\.xml$/.test(entryName))) {
    const xml = entry.getData().toString('utf8');
    const marked = xml.replace(new RegExp(`<w:t[^>]*>${HEADER_SLOT}</w:t>`), () => WATERMARK);
    if (marked === xml) continue;
    placed += 1;
    zip.updateFile(entry, Buffer.from(marked, 'utf8'));
  }
  if (placed === 0) throw new Error('Onay bekleyen taslağa filigran eklenemedi.');
  return zip.toBuffer();
}
