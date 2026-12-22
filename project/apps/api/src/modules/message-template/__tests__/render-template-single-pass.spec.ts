/**
 * F07 R03 PR-7 — renderTemplate tek geçiş + düz metin sözleşmesi (saf test; veritabanı yok).
 *
 * Ölçülen katman: MessageTemplateService.renderTemplate (prisma kullanılmaz).
 * Sabitlenen davranış:
 *  1. Yerleştirilen DEĞER ikinci kez şablon gibi yorumlanmaz (değer içindeki {{…}} aynen kalır).
 *  2. Değer içindeki `$&`, `$'`, `$$`, "$`" String.replace özel deseni olarak işlenmez.
 *  3. `{{ ad }}` (boşluklu) biçimi `{{ad}}` ile aynı alanı çözer — konu ve gövdede.
 *  4. Çözülemeyen alan YALNIZ özgün şablondan hesaplanır; fail-closed sözleşme
 *     (UnresolvedTemplateTokenError, yalnız alan ADLARI) değişmez.
 * Bütün değerler sentetiktir.
 */
import { MessageTemplateService, UnresolvedTemplateTokenError } from '../message-template.service';

const svc = new MessageTemplateService(null as any);

describe('F07 PR-7 — renderTemplate tek geçiş ve düz metin', () => {
  it('değer içindeki {{…}} ikinci kez şablon gibi YORUMLANMAZ (sıra bağımsız)', () => {
    const out = svc.renderTemplate(
      { subject: '{{a}} / {{b}}', body: 'A={{a}} B={{b}}' },
      { a: '{{b}}', b: 'İKİNCİ' },
    );
    expect(out.body).toBe('A={{b}} B=İKİNCİ');
    expect(out.subject).toBe('{{b}} / İKİNCİ');

    const reversed = svc.renderTemplate({ body: 'A={{a}} B={{b}}' }, { b: 'İKİNCİ', a: '{{b}}' });
    expect(reversed.body).toBe('A={{b}} B=İKİNCİ');
  });

  it('değer şablonda olmayan bir alan adı taşıyorsa çözülemeyen alan SAYILMAZ, aynen kalır', () => {
    const out = svc.renderTemplate({ body: 'Not: {{items}}' }, { items: 'kalem {{bilinmeyenAlan}} açıklaması' });
    expect(out.body).toBe('Not: kalem {{bilinmeyenAlan}} açıklaması');
  });

  it.each([
    ['$&', 'Tutar: 100 $& TL'],
    ["$'", "Tutar: 100 $' TL"],
    ['$$', 'Tutar: 100 $$ TL'],
    ['$`', 'Tutar: 100 $` TL'],
    ['$1', 'Tutar: 100 $1 TL'],
  ])('değer içindeki %s aynen kalır (konu ve gövde)', (_label, value) => {
    const out = svc.renderTemplate({ subject: 'K: {{totalAmount}}', body: 'G: {{totalAmount}} son' }, { totalAmount: value });
    expect(out.body).toBe(`G: ${value} son`);
    expect(out.subject).toBe(`K: ${value}`);
  });

  it('{{ ad }} boşluklu biçim desteklenir (konu ve gövde)', () => {
    const out = svc.renderTemplate(
      { subject: 'Sayın {{ clientName }}', body: 'Merhaba {{ clientName }}, dosya {{caseFileNumber}} / {{  caseFileNumber}}' },
      { clientName: 'Sentetik Müvekkil', caseFileNumber: 'S-0001' },
    );
    expect(out.subject).toBe('Sayın Sentetik Müvekkil');
    expect(out.body).toBe('Merhaba Sentetik Müvekkil, dosya S-0001 / S-0001');
  });

  it('özgün şablondaki karşılıksız alan fail-closed kalır: yalnız alan ADLARI, sıralı, tekil', () => {
    let caught: unknown;
    try {
      svc.renderTemplate(
        { subject: '{{zEksik}}', body: 'Merhaba {{clientName}}, {{ aEksik }} ve {{zEksik}}' },
        { clientName: 'GİZLİ SENTETİK AD' },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnresolvedTemplateTokenError);
    expect((caught as UnresolvedTemplateTokenError).tokenNames).toEqual(['aEksik', 'zEksik']);
    expect((caught as Error).message).not.toContain('GİZLİ SENTETİK AD');
  });

  it('değer {{baska}} içerir + şablonda ayrıca {{eksik}} var → yalnız özgün şablonun alanı raporlanır', () => {
    let caught: unknown;
    try {
      svc.renderTemplate(
        { subject: 'K: {{dolu}}', body: 'G: {{dolu}} / {{eksik}}' },
        { dolu: 'metin {{baska}} devamı' },
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnresolvedTemplateTokenError);
    expect((caught as UnresolvedTemplateTokenError).tokenNames).toEqual(['eksik']);
  });

  it('prototip adları ({{constructor}}, {{toString}}) alan DEĞERİ sayılmaz: tokens={} → fail-closed', () => {
    let caught: unknown;
    try {
      svc.renderTemplate({ subject: '{{toString}}', body: 'A={{constructor}} B={{ toString }}' }, {});
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnresolvedTemplateTokenError);
    expect((caught as UnresolvedTemplateTokenError).tokenNames).toEqual(['constructor', 'toString']);
    // Açıkça verilen aynı adlı alan ise normal çözülür (ad yasağı değil, sızıntı sabiti).
    const out = svc.renderTemplate({ body: 'A={{constructor}}' }, { constructor: 'düz metin' } as any);
    expect(out.body).toBe('A=düz metin');
  });

  it('anahtarı verilip değeri boş/undefined olan alan boş metne çözülür (mevcut sözleşme)', () => {
    const out = svc.renderTemplate({ body: '[{{officeIban}}][{{officePhone}}]' }, { officeIban: undefined, officePhone: '' });
    expect(out.body).toBe('[][]');
  });

  it('konu yoksa konu üretilmez; gövde çözülür', () => {
    const out = svc.renderTemplate({ subject: null, body: '{{a}}' }, { a: 'x' });
    expect(out.subject).toBeUndefined();
    expect(out.body).toBe('x');
  });
});

/**
 * Tarama süresi sözleşmesi: şablon gövdesi büro kullanıcısının yazdığı serbest metindir ve tarama
 * eşzamanlı çalışır; süre girdi uzunluğuyla DOĞRUSAL büyümelidir. Kapanmayan `{{` + uzun boşluk
 * dizisi, boşluğu birden çok niceleyicinin paylaştığı bir ifadede kübik geri izleme üretir
 * (2.000 boşlukta saniyeler, 50.000 boşlukta saatler) ve Node olay döngüsünü kilitler.
 * Sınırlar doğrusal taramanın (≈1 ms) çok üstünde, kübik taramanın çok altındadır.
 */
describe('F07 PR-7 — renderTemplate tarama süresi doğrusal (geri izleme kilidi yok)', () => {
  const elapsedMs = (run: () => void): number => {
    const start = process.hrtime.bigint();
    run();
    return Number(process.hrtime.bigint() - start) / 1e6;
  };

  it('kapanmayan {{ + 2.000 boşluk: gövde aynen kalır ve tarama 250 ms altında biter', () => {
    const body = '{{' + ' '.repeat(2000) + '<p>son</p>';
    let out: { subject?: string; body: string } | undefined;
    const ms = elapsedMs(() => {
      out = svc.renderTemplate({ subject: body, body }, { a: 'x' });
    });
    expect(out?.body).toBe(body);
    expect(out?.subject).toBe(body);
    expect(ms).toBeLessThan(250);
  });

  it.each([
    ['kapanmayan {{ + 50.000 boşluk', '{{' + ' '.repeat(50000) + '<p>son</p>'],
    ['kapanmayan {{ + 50.000 sekme/satır sonu', '{{' + '\t\n'.repeat(25000) + 'son'],
    ['kapanmayan {{ + 50.000 harf', '{{' + 'a'.repeat(50000)],
    ['12.500 kez yinelenen kapanmayan {{', '{{ a'.repeat(12500)],
    ['boşluk + tek } ile yarım kapanış', '{{' + ' '.repeat(50000) + '} son'],
  ])('%s: gövde aynen kalır ve tarama 1 sn altında biter', (_label, body) => {
    let out: { subject?: string; body: string } | undefined;
    const ms = elapsedMs(() => {
      out = svc.renderTemplate({ body }, { a: 'x' });
    });
    expect(out?.body).toBe(body);
    expect(ms).toBeLessThan(1000);
  });

  it('uzun boşluklu AMA kapanan alan çözülür; sekme ve satır sonu da kırpılır', () => {
    const pad = ' '.repeat(50000);
    let out: { subject?: string; body: string } | undefined;
    const ms = elapsedMs(() => {
      out = svc.renderTemplate({ body: `[{{${pad}a${pad}}}][{{\t\na\r\n}}]` }, { a: 'x' });
    });
    expect(out?.body).toBe('[x][x]');
    expect(ms).toBeLessThan(1000);
  });

  it('boş ve yalnız boşluk içeren {{}} alan sayılmaz: aynen kalır, hata üretmez', () => {
    const out = svc.renderTemplate({ body: 'A={{}} B={{   }} C={{a}}' }, { a: 'x' });
    expect(out.body).toBe('A={{}} B={{   }} C=x');
  });

  it('alan adı biçiminde olmayan {{…}} (tireli, iç boşluklu) aynen kalır, hata üretmez', () => {
    const out = svc.renderTemplate({ body: '{{ a-b }} {{a b}} {{a}}' }, { a: 'x' });
    expect(out.body).toBe('{{ a-b }} {{a b}} x');
  });
});
