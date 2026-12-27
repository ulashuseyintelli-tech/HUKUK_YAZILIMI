import { Prisma } from '@prisma/client';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadCaseOwnership } from '../../client-statement/client-statement-case-ownership';
import { advanceLimits, assertAdvanceCovers, InsufficientAdvanceException, lockCaseAdvance } from '../advance-sufficiency';

/** Karar 20 (MÜVEKKİL BAZI): ortak dosyada müvekkil sınırı (soru 11-B), ayıklanan satırlar ve ret iletileri (saf). HTTP + veritabanı kanıtı ayrı spec'tedir. */
type Row = Record<string, unknown>;
let sequence = 0;
const row = (amount: string, client: string | null, over: Row = {}): Row => ({
  id: `l${++sequence}`, type: amount.startsWith('-') ? 'DEBIT' : 'CREDIT', amount: new Prisma.Decimal(amount), currency: 'TRY',
  source: 'manual', sourceId: null, postingKey: null, owners: client ? [{ clientId: client }] : [], ...over,
});
/** Dağıtımın avans mahsubu; `link` dağıtım satırının yazdığı alacaklı bağı. */
const offset = (amount: string, link: string | null, client: string | null = null, over: Row = {}) => {
  const id = `d${++sequence}`;
  return Object.assign(row(amount, client, { source: `disposition_line:${id}`, sourceId: id, ...over }), { link });
};
const ownershipOf = async (rows: Row[], clients = ['a', 'b']) => {
  const lines = rows.filter((r) => 'link' in r).map((r) => ({ id: r.sourceId, caseClientId: r.link, disposition: { beneficiaryScope: 'MULTI', caseClientId: null } }));
  const none = jest.fn().mockResolvedValue([]);
  const db = {
    case: { findFirst: jest.fn().mockResolvedValue({ clientId: null, caseClients: clients.map((id) => ({ id: `cc-${id}`, clientId: id })), expenseRequests: [] }) },
    collectionDispositionLine: { findMany: jest.fn(async (args: { where: Row }) => ('id' in args.where ? lines : [])) },
    clientPayout: { findMany: none }, balanceLedger: { findMany: jest.fn().mockResolvedValue(rows) }, expensePayment: { findMany: none }, expenseRequest: { findMany: none },
  };
  return loadCaseOwnership(db as never, { tenantId: 't', caseId: 'k', caseBalanceId: 'cb' });
};
const account = (balance: string, currency = 'TRY') => ({ balance: new Prisma.Decimal(balance), currency });
const refusal = async (rows: Row[], client: string | null, balance: string, amount: number, clients?: string[], currency?: string) => {
  const ownership = await ownershipOf(rows, clients);
  try { assertAdvanceCovers(ownership, client, account(balance, currency), amount); return null; } catch (error) { return error as InsufficientAdvanceException; }
};
const text = (error: InsufficientAdvanceException | null) => (error?.getResponse() as { message?: string } | undefined)?.message;
const code = (error: InsufficientAdvanceException | null) => (error?.getResponse() as { code?: string } | undefined)?.code;

describe('müvekkilin kendi avansı', () => {
  it.each([
    ["A 0 / B 5.000, A'ya 1", [row('5000', 'b')], '5000', 1, true],
    ['tam eşitlik', [row('400', 'a'), row('5000', 'b')], '5400', 400, false],
    ['bir kuruş fazlası', [row('400', 'a'), row('5000', 'b')], '5400', 400.01, true],
    ['ondalık toplam (0,10 + 0,20 = 0,30)', [row('0.10', 'a'), row('0.20', 'a'), row('5', 'b')], '5.30', 0.3, false],
    ['eski eksi A', [row('-600', 'a'), row('5000', 'b')], '4400', 1, true],
    ['belirsiz artı kimseye girmez', [row('300', 'a'), row('5000', null)], '5300', 301, true],
    ['belirsiz artı kendi avansını azaltmaz', [row('300', 'a'), row('5000', null)], '5300', 300, false],
    ['belirsiz net eksi A tutarından düşülür (B parası varken)', [row('1000', 'a'), row('5000', 'b'), row('-400', null)], '5600', 601, true],
    ['belirsiz net eksi: kalan kullanılabilir', [row('1000', 'a'), row('5000', 'b'), row('-400', null)], '5600', 600, false],
    ['belirsiz satırların neti artıysa düşülmez', [row('1000', 'a'), row('5000', 'b'), row('500', null), row('-400', null)], '6100', 1000, false],
  ] as [string, Row[], string, number, boolean][])('%s', async (_name, rows, balance, amount, refused) => {
    const error = await refusal(rows, 'a', balance, amount);
    expect([code(error), error instanceof InsufficientAdvanceException]).toEqual(refused ? ['ADVANCE_CLIENT_INSUFFICIENT', true] : [undefined, false]);
  });

  it('kaynağı doğrulanamayan satır da belirsiz sayılır: artısı kullanılamaz, net eksisi düşülür', async () => {
    const lost = (amount: string) => row(amount, null, { source: 'expense_payment:yok', sourceId: amount.startsWith('-') ? 'celisen' : 'yok' });
    expect(text(await refusal([lost('5000')], 'a', '5000', 1))).toContain('kaynağı doğrulanamayan avans hareketi var');
    const limits = advanceLimits(await ownershipOf([row('1000', 'a'), row('5000', 'b'), lost('-400')]), 'a', account('5600'));
    expect(limits?.available.toFixed(2)).toBe('600.00');
  });

  it.each([
    ['satırda yazılı alacaklı (türetilir)', offset('1000', 'cc-b')],
    ['alacaklısı yazılmamış, belgeyle atanmış (RECORDED)', offset('1000', null, 'b')],
  ])('dağıtım mahsubu harcanamaz: %s', async (_name, line) => {
    const rows = [row('5000', 'a'), row('300', 'b'), line];
    const error = await refusal(rows, 'b', '5300', 301);
    expect(text(error)).toMatch(/Kullanılabilir: 300,00 TL.*avans mahsubu bu tutara dahil değildir/);
    expect(await refusal(rows, 'b', '5300', 300)).toBeNull();
  });

  it('eksi dağıtım satırı toplamda kalır; sahibi belirsiz mahsup belirsiz artı sayılmaz', async () => {
    const minus = await ownershipOf([row('1000', 'a'), row('5000', 'b'), offset('-200', null, 'a', { type: 'CREDIT' })]);
    expect(advanceLimits(minus, 'a', account('5800'))?.available.toFixed(2)).toBe('800.00');
    // Belirsiz mahsup, belirsiz borcu kapatmış gibi gösterilmez.
    const mixed = await ownershipOf([row('1000', 'a'), row('5000', 'b'), row('-400', null), offset('1000', null)]);
    expect(advanceLimits(mixed, 'a', account('5600'))?.available.toFixed(2)).toBe('600.00');
  });
});

describe('dosya bakiyesi', () => {
  it('soru 11-B: sahibi belli açık yalnız sahibini sınırlar; dosya toplamı ayrı sınır değildir (A −300 / B 1.000)', async () => {
    const rows = [row('-300', 'a'), row('1000', 'b')];
    expect(await refusal(rows, 'b', '700', 1000)).toBeNull();
    const over = await refusal(rows, 'b', '700', 1000.01);
    expect(code(over)).toBe('ADVANCE_CLIENT_INSUFFICIENT');
    expect(text(over)).toBe('Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 1.000,00 TL, Gerekli: 1.000,01 TL. Kayıt yapılmadı.');
    expect(code(await refusal(rows, 'a', '700', 1))).toBe('ADVANCE_CLIENT_INSUFFICIENT');
  });

  it('soru 11-B: sahibi belirsiz açık herkesi sınırlar ve bir kez düşülür (A −300 / B 1.000 / belirsiz −200)', async () => {
    const rows = [row('-300', 'a'), row('1000', 'b'), row('-200', null)];
    expect(await refusal(rows, 'b', '500', 800)).toBeNull();
    expect(text(await refusal(rows, 'b', '500', 800.01))).toMatch(/Kullanılabilir: 800,00 TL.*net eksiği bu tutardan düşüldü/);
  });

  it('dosya bakiyesi kayıtlı hareketlerin toplamından düşükse fark sahibi belirsiz açıktır; yüksekse kimsenin avansı değildir', async () => {
    const rows = [row('-300', 'a'), row('1000', 'b')];
    expect(await refusal(rows, 'b', '600', 900)).toBeNull();
    const low = text(await refusal(rows, 'b', '600', 901));
    expect(low).toMatch(/Kullanılabilir: 900,00 TL.*bakiyesi kayıtlı hareketlerin toplamından düşük/);
    expect(code(await refusal(rows, 'b', '5000', 1000.01))).toBe('ADVANCE_CLIENT_INSUFFICIENT');
    // Açıklanamayan fazla, belirsiz borcu kapatmış sayılmaz.
    expect(code(await refusal([...rows, row('-200', null)], 'b', '5000', 801))).toBe('ADVANCE_CLIENT_INSUFFICIENT');
    // Belirsiz artı, aynı büyüklükteki açıklanamayan eksiği karşılar: aynı tutar iki kez düşülmez.
    expect(await refusal([...rows, row('100', null)], 'b', '700', 1000)).toBeNull();
    // Mahsup dosya bakiyesini artırmaz; fark sayılmaz.
    expect(await refusal([...rows, offset('400', 'cc-a')], 'b', '700', 1000)).toBeNull();
  });

  it.each([
    ['tek müvekkilli dosya: sahibi yazılmamış eski avans', [row('500', null)], 'a', ['a']],
    ['müvekkili bağlı olmayan dosya', [row('500', null)], null, []],
  ] as [string, Row[], string | null, string[]][])('%s bugünkü gibidir: yalnız dosya bakiyesi, ileti birebir', async (_name, rows, client, clients) => {
    expect(await refusal(rows, client, '500', 500, clients)).toBeNull();
    const error = await refusal(rows, client, '500', 501, clients);
    expect(error?.getResponse()).toEqual({ statusCode: 400, error: 'Bad Request', message: 'Yetersiz bakiye. Mevcut: 500,00 TL, Gerekli: 501,00 TL' });
  });
});

describe('ileti', () => {
  it('yalnız seçilen müvekkilin tutarını yazar; hesabın para birimiyle', async () => {
    const usd = (r: Row) => ({ ...r, currency: 'USD' });
    const error = await refusal([usd(row('400', 'a')), usd(row('5000', 'b'))], 'a', '5400', 1000, undefined, 'USD');
    expect(error?.getResponse()).toEqual({
      code: 'ADVANCE_CLIENT_INSUFFICIENT',
      message: 'Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 400,00 USD, Gerekli: 1.000,00 USD. Kayıt yapılmadı.',
    });
  });

  it('eksiyse 0,00 ve eksinin kapanması gerektiği yazılır', async () => {
    const negative = text(await refusal([row('-600', 'a'), row('5000', 'b')], 'a', '4400', 1));
    expect(negative).toContain('Kullanılabilir: 0,00 TL');
    expect(negative).toContain('eksi kapanmadan yeni gider yazılamaz');
    expect(negative).not.toMatch(/600|4\.400|5\.000/);
  });

  it('belirsiz satır varsa çözüm yolunu, net eksi düşüldüyse nedenini yazar', async () => {
    expect(text(await refusal([row('5000', null)], 'a', '5000', 1))).toContain('"Müvekkili belirle"');
    const reduced = text(await refusal([row('1000', 'a'), row('5000', 'b'), row('-400', null)], 'a', '5600', 700));
    expect(reduced).toMatch(/Kullanılabilir: 600,00 TL.*net eksiği bu tutardan düşüldü/);
  });

  it('eksi müvekkilin kendi satırlarından değil belirsiz borçtan geliyorsa "Avans eksi" denmez; neden ve çözüm yolu yazılır', async () => {
    const debt = [row('1000', 'a'), row('-400', null)];
    expect(text(await refusal(debt, 'b', '600', 100))).toBe('Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 0,00 TL, Gerekli: 100,00 TL. '
      + 'Kayıt yapılmadı. Müvekkili belirsiz hareketlerin net eksiği bu tutardan düşüldü; eksi kapanmadan yeni gider yazılamaz. '
      + 'Dosyada müvekkili belirsiz avans hareketi var; avans hareketlerinde "Müvekkili belirle" ile belirlenmeden kullanılamaz.');
    // Kendi satırları da eksiyse ikisi birlikte yazılır.
    expect(text(await refusal([...debt, row('-50', 'b')], 'b', '550', 100))).toMatch(/Avans eksi; eksi kapanmadan yeni gider yazılamaz\. .*net eksiği bu tutardan düşüldü\./);
  });

  it('K-8: öteki müvekkilin eksisi ne tutara ne iletiye yansır', async () => {
    const rows = [row('600', 'a'), row('-200', 'b')];
    expect(text(await refusal(rows, 'a', '400', 700)))
      .toBe('Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 600,00 TL, Gerekli: 700,00 TL. Kayıt yapılmadı.');
    expect(await refusal([row('100', 'a'), row('-300', 'b')], 'a', '-200', 100)).toBeNull(); // dosya eksideyken de
    const both = await ownershipOf([row('-100', 'a'), row('-300', 'b')]);
    expect(advanceLimits(both, 'a', account('-400'))!.available.toFixed(2)).toBe('-100.00');
  });

  it("öteki müvekkilin mahsubu ya da farklı para birimli eski satırı A'nın yanıtını değiştirmez", async () => {
    const error = await refusal([row('400', 'a'), row('5000', 'b', { currency: 'USD' }), offset('1000', 'cc-b')], 'a', '5400', 1000);
    expect(text(error)).toBe('Seçilen müvekkilin masraf avansı yetersiz. Kullanılabilir: 400,00 TL, Gerekli: 1.000,00 TL. Kayıt yapılmadı.');
  });

  it.each([['kendi satırı', 'a'], ['belirsiz satır', null]])('eski %s başka para birimindeyse toplanmaz: ayrı kod, kullanıcının seçimi suçlanmaz', async (_name, owner) => {
    const error = await refusal([row('400', 'a'), row('5000', 'b'), row('10', owner, { currency: 'USD' })], 'a', '5410', 1);
    expect([error?.getStatus(), code(error)]).toEqual([409, 'ADVANCE_LEDGER_CURRENCY_INCONSISTENT']);
    expect(text(error)).toContain('Sorun seçtiğiniz para biriminde değil');
  });
});

it('avans kilidinin anahtar metni değişmez (eski derlemeyle aynı kilit)', async () => {
  const lock = jest.fn().mockResolvedValue(1);
  await lockCaseAdvance({ $executeRaw: lock } as never, 'buro', 'dosya');
  expect([Array.from(lock.mock.calls[0][0]).join('?'), lock.mock.calls[0][1]]).toEqual([
    'SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', 'advance-currency|buro|dosya',
  ]);
});

/**
 * `CaseBalanceService.adjust()` yeterlilik aramadan bakiyeyi azaltır; üretimde çağıranı yoktur. Onaysız ödeme düzeltmesi yapan eski
 * `reversePayment()` girişi kaldırılmıştır (owner kararı 27.12.2026, soru 80); geri gelmemelidir. Bir uca bağlanırlarsa karar 20 sınırı aşılır: önce hangi avansa bakılacağı kararlaştırılmalıdır.
 */
it('yeterlilik aramayan iki iç yolun üretimde çağıranı yok', () => {
  const root = join(__dirname, '../../..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : files(path);
    return /\.ts$/.test(name) && !/\.spec\.ts$/.test(name) ? [path] : [];
  });
  const callers = files(root).filter((path) => {
    const source = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    return /\b(?:caseBalance\w*|balanceService|advanceLedger\w*)\s*[!?]?\.\s*adjust\s*\(/i.test(source)
      || /\.\s*reversePayment\s*\(/.test(source);
  });
  expect(callers.map((path) => path.slice(root.length + 1))).toEqual([]);
});
