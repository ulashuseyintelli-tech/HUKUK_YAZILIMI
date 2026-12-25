/**
 * Yerel exchange.dtd biçimindeki XML'in içe aktarma ön izlemesi için dar okuyucu.
 *
 * Dosya içeriği hiçbir aşamada tarayıcının HTML/XML ayrıştırıcısına verilmez ve DOM düğümü üretilmez
 * (CodeQL js/xss-through-dom). Biçimi bozuk belge reddedilir. DOCTYPE içinde gömülü tanım (internal subset)
 * ve tanımsız varlık desteklenmez: ön izleme eksik değer göstermek yerine hata verir.
 */
export interface ExchangeXmlSummary {
  dosyaTipi: string;
  takipTuru: string;
  mahiyetKodu: string;
  birimKodu: string;
  takipTarihi: string;
  tarafSayisi: number;
  alacakKalemiSayisi: number;
  toplamTutar: number;
  paraBirimi: string;
}

/** Belge sırasındaki öğe. Alt öğeler `elements[i + 1 .. elementEnd)`, metni `texts[textStart .. textEnd)` aralığıdır. */
interface XmlElement {
  qName: string;
  localName: string;
  attributes: Map<string, string>;
  elementEnd: number;
  textStart: number;
  textEnd: number;
}

const NAME = String.raw`[\p{L}_:][\p{L}\p{M}\p{N}_:.\-]*`;
const LITERAL = `(?:"[^"]*"|'[^']*')`;
const XML_DECLARATION = /<\?xml[ \t\n][^?<>]*\?>/y;
const DOCTYPE = new RegExp(
  `<!DOCTYPE[ \\t\\n]+${NAME}(?:[ \\t\\n]+(?:SYSTEM|PUBLIC[ \\t\\n]+${LITERAL})[ \\t\\n]+${LITERAL})?[ \\t\\n]*([>[])`,
  "uy",
);
const PROCESSING_INSTRUCTION = new RegExp(`<\\?(${NAME})(?=[ \\t\\n?])`, "uy");
const OPEN_TAG = new RegExp(`<(${NAME})`, "uy");
const ATTRIBUTE = new RegExp(`[ \\t\\n]+(${NAME})[ \\t\\n]*=[ \\t\\n]*(?:"([^"<]*)"|'([^'<]*)')`, "uy");
const OPEN_TAG_END = /[ \t\n]*(\/?)>/y;
const CLOSE_TAG = new RegExp(`</(${NAME})[ \\t\\n]*>`, "uy");
const FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const PREDEFINED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function invalid(): Error {
  return new Error("Geçersiz XML formatı");
}

function decodeEntities(value: string): string {
  return value.replace(/&([^&;]*;?)/g, (_match, body: string) => {
    if (!body.endsWith(";")) throw invalid();
    const name = body.slice(0, -1);
    if (Object.hasOwn(PREDEFINED_ENTITIES, name)) return PREDEFINED_ENTITIES[name];
    const numeric = /^#(?:x([0-9a-fA-F]+)|([0-9]+))$/.exec(name);
    if (!numeric) throw invalid();
    const code = numeric[1] ? parseInt(numeric[1], 16) : parseInt(numeric[2], 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw invalid();
    const character = String.fromCodePoint(code);
    if (FORBIDDEN_CHARACTER.test(character)) throw invalid();
    return character;
  });
}

function readElements(source: string): { elements: XmlElement[]; texts: string[] } {
  const xml = source.replace(/\r\n?/g, "\n");
  if (FORBIDDEN_CHARACTER.test(xml)) throw invalid();

  const elements: XmlElement[] = [];
  const texts: string[] = [];
  const open: XmlElement[] = [];
  let doctypeSeen = false;
  let position = 0;

  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = position;
    const match = pattern.exec(xml);
    if (match) position = pattern.lastIndex;
    return match;
  };
  const takeUntil = (openingLength: number, terminator: string): string => {
    const end = xml.indexOf(terminator, position + openingLength);
    if (end < 0) throw invalid();
    const body = xml.slice(position + openingLength, end);
    position = end + terminator.length;
    return body;
  };
  const close = (element: XmlElement) => {
    element.elementEnd = elements.length;
    element.textEnd = texts.length;
  };

  take(XML_DECLARATION);
  while (position < xml.length) {
    if (xml[position] !== "<") {
      const next = xml.indexOf("<", position);
      const text = xml.slice(position, next < 0 ? xml.length : next);
      position += text.length;
      if (open.length === 0 ? /[^ \t\n]/.test(text) : text.includes("]]>")) throw invalid();
      if (open.length > 0) texts.push(decodeEntities(text));
    } else if (xml.startsWith("<!--", position)) {
      const comment = takeUntil(4, "-->");
      if (comment.includes("--") || comment.endsWith("-")) throw invalid();
    } else if (xml.startsWith("<![CDATA[", position)) {
      if (open.length === 0) throw invalid();
      texts.push(takeUntil(9, "]]>"));
    } else if (xml.startsWith("<!", position)) {
      const doctype = doctypeSeen || elements.length > 0 ? null : take(DOCTYPE);
      if (!doctype) throw invalid();
      if (doctype[1] === "[") throw new Error("XML içinde gömülü DOCTYPE tanımı desteklenmiyor");
      doctypeSeen = true;
    } else if (xml.startsWith("<?", position)) {
      const instruction = take(PROCESSING_INSTRUCTION);
      if (!instruction || instruction[1].toLowerCase() === "xml") throw invalid();
      takeUntil(0, "?>");
    } else if (xml.startsWith("</", position)) {
      const tag = take(CLOSE_TAG);
      const element = open.pop();
      if (!tag || !element || element.qName !== tag[1]) throw invalid();
      close(element);
    } else {
      const tag = take(OPEN_TAG);
      if (!tag || (open.length === 0 && elements.length > 0)) throw invalid();
      const attributes = new Map<string, string>();
      for (let attribute = take(ATTRIBUTE); attribute; attribute = take(ATTRIBUTE)) {
        if (attributes.has(attribute[1])) throw invalid();
        attributes.set(attribute[1], decodeEntities((attribute[2] ?? attribute[3]).replace(/[\t\n]/g, " ")));
      }
      const end = take(OPEN_TAG_END);
      if (!end) throw invalid();
      const element: XmlElement = {
        qName: tag[1],
        localName: tag[1].slice(tag[1].indexOf(":") + 1),
        attributes,
        elementEnd: 0,
        textStart: texts.length,
        textEnd: 0,
      };
      elements.push(element);
      if (end[1]) close(element);
      else open.push(element);
    }
  }
  if (open.length > 0 || elements.length === 0) throw invalid();
  return { elements, texts };
}

export function readExchangeXmlSummary(xml: string): ExchangeXmlSummary {
  const { elements, texts } = readElements(xml);
  const dosya = elements.find((element) => element.localName === "dosya");
  if (!dosya) throw new Error("XML içinde <dosya> elementi bulunamadı");

  let tarafSayisi = 0;
  let alacakKalemiSayisi = 0;
  let toplamTutar = 0;
  elements.forEach((element, index) => {
    if (element.localName === "taraf") tarafSayisi += 1;
    if (element.localName !== "alacakKalemi") return;
    alacakKalemiSayisi += 1;
    for (let child = index + 1; child < element.elementEnd; child += 1) {
      if (elements[child].localName !== "tutar") continue;
      const tutar = texts.slice(elements[child].textStart, elements[child].textEnd).join("");
      if (tutar) toplamTutar += parseFloat(tutar);
      break;
    }
  });

  const attribute = (name: string, fallback: string) => dosya.attributes.get(name) || fallback;
  return {
    dosyaTipi: attribute("dosyaTipi", "1"),
    takipTuru: attribute("takipTuru", "1"),
    mahiyetKodu: attribute("mahiyetKodu", ""),
    birimKodu: attribute("birimKodu", ""),
    takipTarihi: attribute("takipTarihi", ""),
    tarafSayisi,
    alacakKalemiSayisi,
    toplamTutar,
    paraBirimi: attribute("paraBirimi", "TL"),
  };
}
