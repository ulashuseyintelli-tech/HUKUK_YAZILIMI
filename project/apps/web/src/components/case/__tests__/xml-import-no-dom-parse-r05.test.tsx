import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api } from "@/lib/api";
import { readExchangeXmlSummary, type ExchangeXmlSummary } from "@/lib/exchange-xml-summary";
import { XmlImport } from "../XmlImport";

/** FINAL R05, owner kararı 13 (CodeQL #24): seçilen dosya tarayıcının ayrıştırıcısına verilmez; ön izleme aynı kalır. */
const VALID = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE exchangeData SYSTEM "exchange.dtd">
<!-- sentetik -->
<exchangeData><dosyalar>
  <dosya dosyaTipi="1" takipTuru="2" mahiyetKodu='M&amp;1' birimKodu="B&#x31;" takipTarihi="2026-01-02" paraBirimi="USD">
    <taraf sira="1" rolTur="1"/><taraf sira="2" rolTur="2"><ad>Örnek &lt;b&gt;</ad></taraf>
    <alacakKalemi><tutar>100.25</tutar></alacakKalemi>
    <alacakKalemi><ek><tutar><![CDATA[50]]>.5</tutar></ek><tutar>999</tutar></alacakKalemi>
    <alacakKalemi><aciklama>tutarsız</aciklama></alacakKalemi>
  </dosya>
  <dosya takipTuru="6"/>
</dosyalar></exchangeData>
`;

/** Değişiklikten önceki okuma (DOMParser): eşdeğerlik karşılaştırması için, yalnız sabit sentetik girdiyle. */
function previousRead(xml: string): ExchangeXmlSummary {
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  if (doc.querySelector("parsererror")) throw new Error("Geçersiz XML formatı");
  const dosya = doc.querySelector("dosya");
  if (!dosya) throw new Error("XML içinde <dosya> elementi bulunamadı");
  let toplamTutar = 0;
  doc.querySelectorAll("alacakKalemi").forEach((kalem) => {
    const tutar = kalem.querySelector("tutar")?.textContent;
    if (tutar) toplamTutar += parseFloat(tutar);
  });
  return {
    dosyaTipi: dosya.getAttribute("dosyaTipi") || "1",
    takipTuru: dosya.getAttribute("takipTuru") || "1",
    mahiyetKodu: dosya.getAttribute("mahiyetKodu") || "",
    birimKodu: dosya.getAttribute("birimKodu") || "",
    takipTarihi: dosya.getAttribute("takipTarihi") || "",
    tarafSayisi: doc.querySelectorAll("taraf").length,
    alacakKalemiSayisi: doc.querySelectorAll("alacakKalemi").length,
    toplamTutar,
    paraBirimi: dosya.getAttribute("paraBirimi") || "TL",
  };
}

const outcome = (read: (xml: string) => ExchangeXmlSummary, xml: string) => {
  try {
    return read(xml);
  } catch (error) {
    return (error as Error).message;
  }
};

const CASES: Array<[string, string]> = [
  ["tam belge", VALID],
  ["Windows satır sonu", VALID.replace(/\n/g, "\r\n")],
  ["öznitelikte satır sonu ve sekme", '<dosya birimKodu="a\n\tb"/>'],
  ["varsayılan değerler", "<dosya/>"],
  ["boş öznitelik varsayılana düşer", '<dosya takipTuru="" paraBirimi=""/>'],
  ["ad alanı önekli öğe", '<x:dosya xmlns:x="urn:x" takipTuru="3"><x:taraf/></x:dosya>'],
  ["iç içe kalem", "<dosya><alacakKalemi><alacakKalemi><tutar>2</tutar></alacakKalemi><tutar>5</tutar></alacakKalemi></dosya>"],
  ["boş tutar", "<dosya><alacakKalemi><tutar/><x><tutar>7</tutar></x></alacakKalemi></dosya>"],
  ["sayı olmayan tutar", "<dosya><alacakKalemi><tutar>yok</tutar></alacakKalemi></dosya>"],
  ["yorum ve CDATA içindeki etiket sayılmaz", "<dosya><!-- <taraf/> --><n><![CDATA[<taraf/>]]></n><?pi <taraf/> ?></dosya>"],
  ["Türkçe öğe adı", "<dosya><şehir>x</şehir></dosya>"],
  ["dosya yok", "<exchangeData/>"],
  ["boş", ""],
  ["düz metin", "merhaba"],
  ["kapanmamış öğe", "<dosya><taraf></dosya>"],
  ["fazladan kapanış", "<dosya/></dosya>"],
  ["iki kök", "<dosya/><dosya/>"],
  ["kökten sonra metin", "<dosya/>x"],
  ["tırnaksız öznitelik", "<dosya takipTuru=1/>"],
  ["yinelenen öznitelik", '<dosya a="1" a="2"/>'],
  ["öznitelikte küçüktür", '<dosya a="<"/>'],
  ["tanımsız varlık", "<dosya>&yok;</dosya>"],
  ["nesne üyesi adında varlık", "<dosya>&constructor;</dosya>"],
  ["çıplak ampersan", "<dosya>a & b</dosya>"],
  ["geçersiz sayısal başvuru", "<dosya>&#0;</dosya>"],
  ["kapanmamış yorum", "<dosya/><!-- x"],
  ["yorumda çift tire", "<dosya><!-- a -- b --></dosya>"],
  ["kapanmamış CDATA", "<dosya><![CDATA[x</dosya>"],
  ["bildirimden önce boşluk", ' <?xml version="1.0"?><dosya/>'],
  ["HTML", "<!doctype html><img src=x onerror=alert(1)>"],
  ["tanımsız öğe öneki", "<x:dosya/>"],
  ["tanımsız öznitelik öneki", '<dosya a:b="1"/>'],
  ["boş önek", "<:dosya/>"],
  ["boş yerel ad", "<dosya:/>"],
  ["iki iki nokta", '<a:b:dosya xmlns:a="u"/>'],
  ["önek boş ad alanına bağlanamaz", '<x:dosya xmlns:x=""/>'],
  ["aynı ad alanında yinelenen öznitelik", '<dosya xmlns:a="u" xmlns:b="u" a:x="1" b:x="2"/>'],
  ["ayrı ad alanında aynı yerel ad", '<dosya xmlns:a="u" xmlns:b="v" a:x="1" b:x="2" x="3"/>'],
  ["önek kapsamı öğeyle biter", '<dosya><a xmlns:x="u"><x:b/></a><x:c/></dosya>'],
  ["kendini kapatan öğenin öneki sonrakine geçmez", '<dosya><x:a xmlns:x="u"/><x:b/></dosya>'],
  ["içteki bildirim bitince dıştaki geçerlidir", '<dosya xmlns:x="u"><a xmlns:x="v"/><x:taraf/></dosya>'],
  ["varsayılan ad alanı kaldırılabilir", '<dosya xmlns="u"><taraf xmlns=""/></dosya>'],
  ["bildirilmeden xml öneki", '<dosya xml:lang="tr"/>'],
  ["xml öneki kendi ad alanına bağlanabilir", '<dosya xmlns:xml="http://www.w3.org/XML/1998/namespace"/>'],
  ["xml öneki başka ad alanına bağlanamaz", '<dosya xmlns:xml="u"/>'],
  ["başka önek xml ad alanına bağlanamaz", '<dosya xmlns:x="http://www.w3.org/XML/1998/namespace"/>'],
  ["xmlns öneki bildirilemez", '<dosya xmlns:xmlns="u"/>'],
  ["xmlns ad alanı bağlanamaz", '<dosya xmlns:x="http://www.w3.org/2000/xmlns/"/>'],
  ["öğede xmlns öneki", "<xmlns:dosya/>"],
  ["XML bildiriminde sürüm yok", '<?xml encoding="UTF-8"?><dosya/>'],
  ["XML bildirimi anlamsız", "<?xml foo?><dosya/>"],
  ["XML bildirimi boş", "<?xml ?><dosya/>"],
  ["XML bildiriminde geçersiz sürüm", '<?xml version="2.0"?><dosya/>'],
  ["XML bildiriminde sıra yanlış", '<?xml version="1.0" standalone="yes" encoding="UTF-8"?><dosya/>'],
  ["XML bildiriminde geçersiz standalone", '<?xml version="1.0" standalone="evet"?><dosya/>'],
  ["XML bildirimi tam", "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><dosya/>"],
  ["adda orta nokta", "<dosya><a·b/></dosya>"],
  ["adda izinsiz harf", "<dosya><aªb/></dosya>"],
  ["ad rakamla başlayamaz", "<dosya><1a/></dosya>"],
];

describe("XML içe aktarma ön izlemesi", () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(CASES)("önceki okumayla aynı sonuç: %s", (_name, xml) => {
    expect(outcome(readExchangeXmlSummary, xml)).toEqual(outcome(previousRead, xml));
  });

  it("örnek belgenin değerleri", () => {
    expect(readExchangeXmlSummary(VALID)).toEqual({
      dosyaTipi: "1", takipTuru: "2", mahiyetKodu: "M&1", birimKodu: "B1", takipTarihi: "2026-01-02",
      tarafSayisi: 2, alacakKalemiSayisi: 3, toplamTutar: 150.75, paraBirimi: "USD",
    });
  });

  it("gömülü DOCTYPE tanımı eksik değerle okunmaz, gerekçeyle reddedilir", () => {
    const xml = '<!DOCTYPE dosya [<!ENTITY t "5">]><dosya><alacakKalemi><tutar>&t;</tutar></alacakKalemi></dosya>';
    expect(() => readExchangeXmlSummary(xml)).toThrow("gömülü DOCTYPE tanımı desteklenmiyor");
  });

  it("dış DTD bildiren belgede tanımsız varlık reddedilir", () => {
    expect(() => readExchangeXmlSummary('<!DOCTYPE dosya SYSTEM "exchange.dtd"><dosya>&yok;</dosya>')).toThrow("Geçersiz XML formatı");
  });

  it("PUBLIC kimliğinde izinsiz karakter reddedilir, geçerli kimlik okunur", () => {
    expect(() => readExchangeXmlSummary('<!DOCTYPE dosya PUBLIC "-//A<B" "c.dtd"><dosya/>')).toThrow("Geçersiz XML formatı");
    expect(readExchangeXmlSummary('<!DOCTYPE dosya PUBLIC "-//A//B" "c.dtd"><dosya takipTuru="2"/>').takipTuru).toBe("2");
  });

  it("hedefi bozuk işlem yönergesi reddedilir (tarayıcı gibi; jsdom kabul eder)", () => {
    expect(() => readExchangeXmlSummary("<dosya><?a?b ?></dosya>")).toThrow("Geçersiz XML formatı");
  });

  /** Tarayıcı URI olmayan ad alanı adını reddeder, jsdom kabul eder; bu yüzden önceki okumayla karşılaştırılmaz. */
  it.each(["a b", "urn:ş", "ht'tp://x", "://x", "http://x:y/", "http://x:/", "http://x/%zz", "http://x/[a]"])("URI olmayan ad alanı adı reddedilir: %s", (uri) => {
    expect(() => readExchangeXmlSummary(`<dosya xmlns:x="${uri}"/>`)).toThrow("Geçersiz XML formatı");
  });

  it.each(["urn:x", "http://a.b:80/c?d#e", "http://u@[::1]/", "//a/b", "../a", "http://x/%C5%9F"])("URI olan ad alanı adı okunur: %s", (uri) => {
    expect(readExchangeXmlSummary(`<x:dosya xmlns:x="${uri}" takipTuru="3"/>`).takipTuru).toBe("3");
  });

  it("çok derin ve çok büyük belge takılmaz", () => {
    const deep = `<dosya>${"<a>".repeat(50_000)}${"</a>".repeat(50_000)}${" ".repeat(200_000)}<taraf/></dosya>`;
    expect(readExchangeXmlSummary(deep).tarafSayisi).toBe(1);
    expect(() => readExchangeXmlSummary(`<dosya ${" ".repeat(200_000)}`)).toThrow("Geçersiz XML formatı");
  });

  it("ekran dosyayı tarayıcı ayrıştırıcısı olmadan okur ve ham XML'i aynen gönderir", async () => {
    const domParser = vi.fn(() => { throw new Error("DOMParser kullanılmamalı"); });
    vi.stubGlobal("DOMParser", domParser);
    const post = vi.spyOn(api, "post").mockResolvedValue({ data: { caseId: "sentetik" } });
    const onImportComplete = vi.fn();
    const { container } = render(<XmlImport onImportComplete={onImportComplete} />);
    const file = Object.assign(new File([VALID], "ornek.xml"), { text: async () => VALID });
    fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });

    expect(await screen.findByText("XML Başarıyla Okundu")).toBeTruthy();
    expect(screen.getByText("İlamlı Takip")).toBeTruthy();
    expect(screen.getByText("M&1")).toBeTruthy();
    expect(screen.getByText("150,75 USD")).toBeTruthy();
    expect(domParser).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Sisteme Aktar"));
    await waitFor(() => expect(onImportComplete).toHaveBeenCalledWith("sentetik"));
    expect(post).toHaveBeenCalledWith("/uyap/xml/import", { xml: VALID });
  });

  it("bozuk dosyada hata gösterir, ön izleme açmaz", async () => {
    const { container } = render(<XmlImport />);
    const file = Object.assign(new File(["<dosya>"], "ornek.xml"), { text: async () => "<dosya>" });
    fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
    expect(await screen.findByText("Geçersiz XML formatı")).toBeTruthy();
    expect(screen.queryByText("Sisteme Aktar")).toBeNull();
  });
});
