/**
 * Yerel exchange.dtd biçimindeki XML'in içe aktarma ön izlemesi için dar okuyucu.
 *
 * Dosya içeriği hiçbir aşamada tarayıcının HTML/XML ayrıştırıcısına verilmez ve DOM düğümü üretilmez
 * (CodeQL js/xss-through-dom). XML 1.0 biçimi ve ad alanı kuralları (önek, yinelenen öznitelik, XML bildirimi)
 * denetlenir. Tarayıcının ayrıştırıcısıyla kabul farkı iki yönlüdür:
 * - Yalnız burada reddedilen: DOCTYPE içinde gömülü tanım (internal subset), dış DTD bildiren belgede tanımsız varlık
 *   ve tarayıcının hoş gördüğü kural dışı yazım (ör. version="1.").
 * - Yalnız burada kabul edilen: tarayıcının derinlik sınırını aşan (yaklaşık 5.000 kat) iç içe öğe, `parsererror` adlı öğe
 *   (eski ekran bunu hata sayardı) ve eşsiz surrogate; sonuncusu dosyadan okunan metinde oluşmaz (File.text() U+FFFD yazar).
 * Bilinen farklar bunlardır; tam eşdeğerlik iddia edilmez. Reddedilen belgede eksik değer yerine hata gösterilir.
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
  /** Bu öğede bildirilen ad alanı önekleri; öğe kapanınca kapsamdan çıkar. */
  declaredPrefixes: string[];
  elementEnd: number;
  textStart: number;
  textEnd: number;
}

/** XML 1.0 (5. baskı) NameStartChar / NameChar, iki nokta hariç; NAME ad alanlı addır (önek:yerel). */
const NAME_START = String.raw`A-Z_a-z\u{C0}-\u{D6}\u{D8}-\u{F6}\u{F8}-\u{2FF}\u{370}-\u{37D}\u{37F}-\u{1FFF}\u{200C}\u{200D}\u{2070}-\u{218F}\u{2C00}-\u{2FEF}\u{3001}-\u{D7FF}\u{F900}-\u{FDCF}\u{FDF0}-\u{FFFD}\u{10000}-\u{EFFFF}`;
const NC_NAME = String.raw`[${NAME_START}][${NAME_START}\-.0-9\u{B7}\u{300}-\u{36F}\u{203F}\u{2040}]*`;
const NAME = `${NC_NAME}(?::${NC_NAME})?`;
const LITERAL = `(?:"[^"]*"|'[^']*')`;
const PUBLIC_ID = String.raw`(?:"[ \n\-'()+,./:=?;!*#@$_%A-Za-z0-9]*"|'[ \n\-()+,./:=?;!*#@$_%A-Za-z0-9]*')`;
const XML_DECLARATION =
  /<\?xml[ \t\n]+version[ \t\n]*=[ \t\n]*(["'])1\.[0-9]+\1(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(["'])[A-Za-z][A-Za-z0-9._-]*\2)?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(["'])(?:yes|no)\3)?[ \t\n]*\?>/y;
const DOCTYPE = new RegExp(
  `<!DOCTYPE[ \\t\\n]+${NAME}(?:[ \\t\\n]+(?:SYSTEM|PUBLIC[ \\t\\n]+${PUBLIC_ID})[ \\t\\n]+${LITERAL})?[ \\t\\n]*([>[])`,
  "uy",
);
const PROCESSING_INSTRUCTION = new RegExp(`<\\?(${NC_NAME})(?=[ \\t\\n]|\\?>)`, "uy");
const OPEN_TAG = new RegExp(`<(${NAME})`, "uy");
const ATTRIBUTE = new RegExp(`[ \\t\\n]+(${NAME})[ \\t\\n]*=[ \\t\\n]*(?:"([^"<]*)"|'([^'<]*)')`, "uy");
const OPEN_TAG_END = /[ \t\n]*(\/?)>/y;
const CLOSE_TAG = new RegExp(`</(${NAME})[ \\t\\n]*>`, "uy");
const FORBIDDEN_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;
const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
/** RFC 3986 URI başvurusu: ad alanı adı buna uymuyorsa tarayıcı da belgeyi reddeder. */
const URI_CHARACTER = String.raw`(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})`;
const URI_REFERENCE = new RegExp(
  String.raw`^(?:[A-Za-z][A-Za-z0-9+.\-]*:|(?![^/?#]*:))` +
    String.raw`(?://(?:(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*@)?(?:\[[0-9A-Fa-f:.]+\]|(?:[A-Za-z0-9\-._~!$&'()*+,;=]|%[0-9A-Fa-f]{2})*)(?::[0-9]+)?(?=[/?#]|$)|(?!//))` +
    String.raw`${URI_CHARACTER}*(?:\?(?:${URI_CHARACTER}|\?)*)?(?:#(?:${URI_CHARACTER}|\?)*)?$`,
);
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

/** Öğenin ad alanı bildirimlerini kapsama ekler, öneklerini denetler; bildirilen önekleri döner. */
function bindNamespaces(qName: string, attributes: Map<string, string>, scope: Map<string, string[]>): string[] {
  const declared: string[] = [];
  for (const [name, uri] of attributes) {
    if (name !== "xmlns" && !name.startsWith("xmlns:")) continue;
    const prefix = name.slice(6);
    if (prefix === "xmlns" || uri === XMLNS_NAMESPACE || !URI_REFERENCE.test(uri)) throw invalid();
    if ((prefix === "xml") !== (uri === XML_NAMESPACE)) throw invalid();
    if (!prefix) continue;
    if (!uri) throw invalid();
    const uris = scope.get(prefix);
    if (uris) uris.push(uri);
    else scope.set(prefix, [uri]);
    declared.push(prefix);
  }
  const namespaceOf = (prefix: string): string => {
    const uri = scope.get(prefix)?.at(-1);
    if (!uri) throw invalid();
    return uri;
  };
  const elementColon = qName.indexOf(":");
  if (elementColon > 0) namespaceOf(qName.slice(0, elementColon));
  const expandedNames = new Set<string>();
  for (const name of attributes.keys()) {
    const colon = name.indexOf(":");
    if (colon < 0 || name.startsWith("xmlns:")) continue;
    const expanded = `${name.slice(colon + 1)} ${namespaceOf(name.slice(0, colon))}`;
    if (expandedNames.has(expanded)) throw invalid();
    expandedNames.add(expanded);
  }
  return declared;
}

function readElements(source: string): { elements: XmlElement[]; texts: string[] } {
  const xml = source.replace(/\r\n?/g, "\n");
  if (FORBIDDEN_CHARACTER.test(xml)) throw invalid();

  const elements: XmlElement[] = [];
  const texts: string[] = [];
  const open: XmlElement[] = [];
  const scope = new Map<string, string[]>([["xml", [XML_NAMESPACE]]]);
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
    element.declaredPrefixes.forEach((prefix) => scope.get(prefix)?.pop());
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
        declaredPrefixes: bindNamespaces(tag[1], attributes, scope),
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
