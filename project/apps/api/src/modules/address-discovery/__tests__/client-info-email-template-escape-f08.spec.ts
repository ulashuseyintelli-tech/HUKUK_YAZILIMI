/**
 * F08 R03 PR-2 (§3.3) — bilgi talebi e-postası: HTML kaçışı ve tek metin (saf test).
 *
 * Kullanıcının düzenlediği metin HTML gövdeye KAÇIŞLANARAK ve aynı içerikle girer; bağlantı
 * adresi öznitelikte kaçışlıdır; çift kaçış yoktur.
 */
import {
  escapeClientInfoEmailHtml,
  generateClientInfoEmailHtml,
  generateClientInfoEmailHtmlFromText,
  generateIntakeLinkTextBlock,
} from '../templates/client-info-email.template';

/**
 * FINAL-R01 B15-5 — HTML gövdenin GÖRÜNÜR metni (test yardımcısı).
 * Kapsayıcının paragrafları sırayla döner: satır kırılımı satır sonuna çevrilir, etiketler sökülür, kaçış BİR KEZ
 * çözülür (`&amp;` en son). Kapsayıcıda paragraf DIŞINDA içerik (başlık, kutu, imza) varsa `outside` doludur.
 */
function visibleHtmlBody(html: string): { paragraphs: string[]; outside: string; hrefs: string[] } {
  const decode = (value: string) =>
    value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  /** Etiketler arasındaki metin parçaları; geriye ham `<` / `>` kalırsa (yarım etiket) test düşer, sessizce silinmez. */
  const textOf = (markup: string) => {
    const text = markup.split(/<[^<>]+>/).join('');
    if (/[<>]/.test(text)) throw new Error('HTML gövdede kaçışlanmamış ya da yarım etiket var');
    return decode(text);
  };
  const container = /<div class="container">([\s\S]*)<\/div>\s*<\/body>/.exec(html)?.[1] ?? '<<kapsayıcı yok>>';
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/g;
  return {
    paragraphs: [...container.matchAll(paragraph)].map(match => textOf(match[1].replace(/<br\s*\/?>\n/g, '\n'))),
    outside: container.replace(paragraph, '').trim(),
    hrefs: [...html.matchAll(/href="([^"]*)"/g)].map(match => decode(match[1])),
  };
}

describe('escapeClientInfoEmailHtml', () => {
  it('beş özel karakteri kaçışlar; & önce işlenir (çift kaçış yok)', () => {
    expect(escapeClientInfoEmailHtml(`<a href="x" onclick='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    expect(escapeClientInfoEmailHtml('&lt;')).toBe('&amp;lt;');
  });
  it.each([null, undefined])('%p boş dizeye döner', (value) => {
    expect(escapeClientInfoEmailHtml(value)).toBe('');
  });
  it('dize olmayan değer metne çevrilip kaçışlanır', () => {
    expect(escapeClientInfoEmailHtml(42)).toBe('42');
  });
});

describe('generateClientInfoEmailHtmlFromText', () => {
  const text = 'Sayın <b>Müvekkil</b>,\r\nİkinci satır & "tırnak"\n<script>alert(1)</script>';

  it('metin kaçışlanır; etiket olarak çalışacak hiçbir kullanıcı içeriği kalmaz', () => {
    const html = generateClientInfoEmailHtmlFromText(text);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Müvekkil</b>');
    expect(html).toContain('&lt;b&gt;Müvekkil&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&amp; &quot;tırnak&quot;');
  });

  it('satır sonları (CRLF / LF) satır kırılımına döner; içerik sırası korunur', () => {
    const html = generateClientInfoEmailHtmlFromText('bir\r\niki\nüç');
    expect(html).toMatch(/bir<br\s*\/?>\s*iki<br\s*\/?>\s*üç/);
  });

  it('bağlantı verilmezse bağlantı bloğu yoktur', () => {
    expect(generateClientInfoEmailHtmlFromText('metin')).not.toContain('href=');
  });

  it('bağlantı adresi öznitelikte kaçışlıdır (öznitelikten çıkış yok)', () => {
    const html = generateClientInfoEmailHtmlFromText('metin', 'https://ornek.invalid/intake/abc"><img src=x onerror=1>');
    expect(html).not.toContain('"><img');
    expect(html).toContain('href="https://ornek.invalid/intake/abc&quot;&gt;&lt;img src=x onerror=1&gt;"');
  });
});

// FINAL-R01 B15-5 — önceki testler HTML için yalnız "içerir / içermez" denetliyordu; HTML'e düzenlenen metnin
// dışında bir cümle (ör. şablon imzası) eklenirse yakalanmıyordu. Buradaki denetimler TAM EŞİTLİKTİR.
describe('FINAL-R01 B15-5 — HTML / düz metin eşliği (tam eşitlik)', () => {
  const url = 'https://form.example.test/intake/SENTETIK-JETON';
  const expiresAt = new Date('2031-03-09T12:00:00.000Z');

  it.each([
    ['tek satır', 'Sentetik tek satır'],
    ['çok satır + boş satır', 'Sayın müvekkilimiz,\n\nBirinci satır\nİkinci satır'],
    ['ardışık boşluk ve girinti (kaynakta korunur)', '  girintili   satır\n\tsekmeli satır  '],
  ])('bağlantısız (%s): HTML görünür metni düz metne EŞİTTİR; başka içerik yoktur', (_label, text) => {
    const body = visibleHtmlBody(generateClientInfoEmailHtmlFromText(text));
    expect(body.paragraphs).toEqual([text]);
    expect(body.outside).toBe('');
    expect(body.hrefs).toEqual([]);
  });

  it('karşı örnek: özel karakterler (<, >, &, tırnaklar, hazır kaçış, sahte etiket) kaçışlı gider; çözülünce metne EŞİTTİR', () => {
    const text = `a < b && c > d; "çift" 'tek' &amp; &lt;zaten kaçışlı&gt;\n</p><p>sahte paragraf</p><br><a href="https://kotu.example.test">x</a>`;
    const html = generateClientInfoEmailHtmlFromText(text);
    const body = visibleHtmlBody(html);
    expect(body.paragraphs).toEqual([text]);
    expect(body.outside).toBe('');
    expect(body.hrefs).toEqual([]); // kullanıcı metnindeki adres bağlantıya DÖNÜŞMEZ
    expect(html).not.toContain('<a href="https://kotu.example.test">');
  });

  it('karşı örnek: CRLF satır sonu HTML\'de tek satır kırılımıdır; eşitlik satır sonu LF\'e indirgenerek kurulur', () => {
    const text = 'bir\r\niki\rüç\ndört';
    const body = visibleHtmlBody(generateClientInfoEmailHtmlFromText(text));
    expect(body.paragraphs).toEqual(['bir\niki\nüç\ndört']);
    expect(body.paragraphs).toEqual([text.replace(/\r\n|\r/g, '\n')]);
  });

  it('bağlantılı: düzenlenen metin birebir; AYNI adres ve AYNI son tarih iki biçimde de vardır; varsayılan şablon cümlesi yoktur', () => {
    const text = 'Sayın müvekkilimiz,\nSentetik <metin> & devamı';
    const html = generateClientInfoEmailHtmlFromText(text, url, expiresAt);
    const body = visibleHtmlBody(html);
    const [intro, plainUrl, plainDeadline, ...rest] = generateIntakeLinkTextBlock(url, expiresAt).split('\n');
    expect(rest).toEqual([]);
    expect(plainUrl).toBe(url);
    expect(plainDeadline).toBe('(Bağlantı 09.03.2031 tarihine kadar geçerlidir.)');
    // Görünür HTML = düzenlenen metin + düz metindeki bloğun AYNI cümleleri (adres yerine düğme etiketi).
    expect(body.paragraphs).toEqual([text, intro, 'Bilgi Formunu Aç', plainDeadline.slice(1, -1)]);
    expect(body.outside).toBe('');
    expect(body.hrefs).toEqual([plainUrl]);
    for (const templateOnly of ['Borçlu Bilgi Talebi', 'Tarafınız adına başlatılan icra dosyasında', 'Saygılarımızla', 'info-box']) {
      expect(html).not.toContain(templateOnly);
    }
  });

  it('bağlantılı, son tarihsiz: iki biçimde de son tarih cümlesi YOKTUR; adres aynıdır', () => {
    const body = visibleHtmlBody(generateClientInfoEmailHtmlFromText('metin', url, null));
    const [intro, plainUrl, ...rest] = generateIntakeLinkTextBlock(url, null).split('\n');
    expect(rest).toEqual([]);
    expect(body.paragraphs).toEqual(['metin', intro, 'Bilgi Formunu Aç']);
    expect(body.hrefs).toEqual([plainUrl]);
  });

  it('karşı örnek: varsayılan şablon (metin düzenlenmediğinde) bu eşitliği TAŞIMAZ — yardımcı şablon içeriğini yakalar', () => {
    const body = visibleHtmlBody(
      generateClientInfoEmailHtml({ clientName: 'Sentetik Müvekkil', debtorName: 'Sentetik Borçlu', caseNumber: 'F08-0001', lawyerName: 'Sentetik Avukat', firmName: 'Sentetik Büro' } as any),
    );
    expect(body.outside).not.toBe('');
    expect(body.paragraphs.length).toBeGreaterThan(1);
  });
});

describe('generateClientInfoEmailHtml (varsayılan şablon)', () => {
  it('müvekkil / borçlu / dosya değerleri kaçışlıdır', () => {
    const html = generateClientInfoEmailHtml({
      clientName: '<i>Sentetik Müvekkil</i>',
      debtorName: 'Borçlu & "Ortağı"',
      caseNumber: '2026/<1>',
    } as any);
    expect(html).not.toContain('<i>Sentetik Müvekkil</i>');
    expect(html).toContain('&lt;i&gt;Sentetik Müvekkil&lt;/i&gt;');
    expect(html).toContain('Borçlu &amp; &quot;Ortağı&quot;');
    expect(html).not.toContain('2026/<1>');
  });
});
