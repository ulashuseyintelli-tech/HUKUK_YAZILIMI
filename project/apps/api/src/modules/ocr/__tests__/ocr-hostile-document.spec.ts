/**
 * Bilerek bozulmuş belge yüklemesi sunucuyu yormaz. Belgeler sentetiktir.
 *  - UDF / DOCX: arşivin beyan ettiği boyut kadar bellek ayrılmaz (adm-zip).
 *  - .doc: belge içeriği Object.prototype'ı değiştiremez (mammoth), uzun `<` dizisi işlemciyi kilitlemez (@xmldom/xmldom).
 */
// pdf-poppler modülü yüklenirken Windows / macOS dışında süreci kapatır; bu spec PDF dönüşümünü sınamaz.
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import * as AdmZip from 'adm-zip';
import { setFlagsFromString } from 'node:v8';
import { ZIP_CONTENT_LIMIT_BYTES } from '../zip-entry.util';
import { OcrService } from '../ocr.service';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
/** Boşluk, sekme ve satır sonu karışık 24 milyon karakter. */
const BLANK = ' \t\n'.repeat(8_000_000);
const CENTRAL_HEADER = Buffer.from('504b0102', 'hex');

function zip(files: Record<string, string>): Buffer {
  const archive = new AdmZip();
  for (const [name, content] of Object.entries(files)) archive.addFile(name, Buffer.from(content, 'utf8'));
  return archive.toBuffer();
}

/** Tek dosyalı arşivin merkezî dizinindeki açılmış boyut beyanını değiştirir. */
function declareSize(archive: Buffer, size: number): Buffer {
  const copy = Buffer.from(archive);
  copy.writeUInt32LE(size, copy.indexOf(CENTRAL_HEADER) + 24);
  return copy;
}

const word = (paragraph: string) =>
  zip({
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `${XML}<w:document ${W}><w:body>${paragraph}</w:body></w:document>`,
  });

describe('OcrService — bozuk belge', () => {
  const service = new OcrService({ get: () => undefined } as never);
  const udf = zip({ 'content.xml': '<template><content><![CDATA[Ödeme günü şimdi]]></content></template>' });
  const docx = zip({ 'word/document.xml': `<w:document ${W}><w:t>Ödeme günü şimdi</w:t></w:document>` });

  afterEach(() => jest.restoreAllMocks());

  it('sağlam UDF ve DOCX okunur', async () => {
    expect((await service.extractTextFromUdf(udf)).text).toContain('Ödeme günü şimdi');
    expect(await service.extractTextFromDocx(docx)).toContain('Ödeme günü şimdi');
  });

  it.each([
    ['UDF', 64 * 1024 * 1024, () => service.extractTextFromUdf(declareSize(udf, 64 * 1024 * 1024))],
    ['DOCX', 64 * 1024 * 1024, () => service.extractTextFromDocx(declareSize(docx, 64 * 1024 * 1024))],
  ])('%s: beyan edilen büyük boyut kadar bellek ayrılmaz', async (_ad, declared, read) => {
    const alloc = jest.spyOn(Buffer, 'alloc');
    await expect(read()).rejects.toThrow('bildirilen boyutu');
    expect(Math.max(0, ...alloc.mock.calls.map(([size]) => size))).toBeLessThan(declared);
  });

  it('sıkıştırma oranının izin verdiği yalan beyan da bellek ayırtmaz', async () => {
    // 200 bin rastgele benzeri bayt: beyan (150 MB) paketli boyutun 1032 katının altında kalır.
    let seed = 1;
    const noise = Array.from({ length: 200_000 }, () => String.fromCharCode(33 + ((seed = (seed * 48271) % 2147483647) % 90))).join('');
    const declared = 150 * 1024 * 1024;
    const archive = declareSize(zip({ 'content.xml': noise }), declared);
    const alloc = jest.spyOn(Buffer, 'alloc');
    await expect(service.extractTextFromUdf(archive)).rejects.toThrow('bildirilen boyutu');
    expect(Math.max(0, ...alloc.mock.calls.map(([size]) => size))).toBeLessThan(declared);
  });

  it('boyutunu doğru bildiren aşırı büyük içerik sınırda durur; sınır arşivin TOPLAMI içindir', async () => {
    const half = Buffer.alloc(ZIP_CONTENT_LIMIT_BYTES / 2 + 1, 32);
    const archive = new AdmZip();
    archive.addFile('word/a.xml', half);
    archive.addFile('word/b.xml', half);
    await expect(service.extractTextFromDocx(archive.toBuffer())).rejects.toThrow('çok büyük');
  }, 60_000);

  // Süreçte çok düzenli ifade derlendiğinde V8 iyileştirmeyi kapatır; `\s+` o hâlde uzun boşlukta yığını doldurur.
  // Yukarıdaki sınır testinin ara sıra "Maximum call stack size exceeded" ile düşmesinin nedeni budur.
  it.each([
    ['DOCX', () => service.extractTextFromDocx(zip({ 'word/document.xml': `<w:p>baş${BLANK}son</w:p>` }))],
    ['UDF', async () => (await service.extractTextFromUdf(zip({ 'content.xml': `<![CDATA[baş${BLANK}son]]>` }))).text],
    ['RTF', async () => (await service.extractText(Buffer.from(`{\\rtf1}baş${BLANK}son`), 'application/rtf', 'a.rtf')).text],
  ])('%s: çok uzun boşluk, düzenli ifade iyileştirmesi kapalıyken de tek boşluğa iner', async (_ad, read) => {
    setFlagsFromString('--no-regexp-optimization');
    try {
      expect(await read()).toBe('baş son');
    } finally {
      setFlagsFromString('--regexp-optimization');
    }
  }, 60_000);

  it('boyutu sıfır beyan edilen dolu dosya açılmadan reddedilir', async () => {
    const full = zip({ 'content.xml': 'A'.repeat(200_000) });
    await expect(service.extractTextFromUdf(declareSize(full, 0))).rejects.toThrow('bildirilen boyutu');
  });

  /** Aynı adı iki kez taşıyan arşiv: adm-zip böyle arşiv YAZMAZ; aynı uzunluktaki ikinci ad baytta değiştirilir. */
  const twice = (name: string, first: string, second: string) => {
    const other = `${name.slice(0, -1)}z`;
    const archive = zip({ [name]: first, [other]: second }).toString('latin1');
    return Buffer.from(archive.split(other).join(name), 'latin1');
  };

  it('aynı adı iki kez taşıyan arşiv okunur: UDF son dosyayı, DOCX ilk dosyayı alır', async () => {
    const udfOf = (text: string) => `<template><content><![CDATA[${text}]]></content></template>`;
    const wordOf = (text: string) => `<w:document ${W}><w:t>${text}</w:t></w:document>`;
    expect((await service.extractTextFromUdf(twice('content.xml', udfOf('birinci metin'), udfOf('ikinci metin')))).text).toBe('ikinci metin');
    expect(await service.extractTextFromDocx(twice('word/document.xml', wordOf('birinci metin'), wordOf('ikinci metin')))).toBe('birinci metin');
  });

  it('.doc: stil türü Object.prototype üzerine yazamaz', async () => {
    const files = new AdmZip(word('<w:p><w:r><w:t>metin</w:t></w:r></w:p>'));
    files.addFile('word/styles.xml', Buffer.from(`${XML}<w:styles ${W}><w:style w:type="__proto__" w:styleId="kirletildi"><w:name w:val="x"/></w:style></w:styles>`));
    try {
      await service.extractTextFromDoc(files.toBuffer()).catch(() => undefined);
      expect(({} as Record<string, unknown>).kirletildi).toBeUndefined();
    } finally {
      delete (Object.prototype as Record<string, unknown>).kirletildi;
    }
  });

  it('.doc: uzun `<` dizisi işlemciyi kilitlemez', async () => {
    const started = process.cpuUsage();
    await service.extractTextFromDoc(word('<'.repeat(32 * 1024))).catch(() => undefined);
    const used = process.cpuUsage(started);
    expect((used.user + used.system) / 1000).toBeLessThan(3000);
  }, 60_000);
});
