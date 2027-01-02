import 'reflect-metadata';
import { CanActivate, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as request from 'supertest';
import type { ITariffRepository, Tariff } from '@shared/types';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TariffService } from '../../tariff/tariff.service';
import { FeeEngineController } from '../fee-engine.controller';
import { FeeEngineService, TARIFF_REPOSITORY } from '../fee-engine.service';

/**
 * POST /fee-engine/preview — takip türü kodu, tek kaynaktan döküm, "hesaplanamadı" (gerçek Nest HTTP seviyesi; DB yok).
 *
 * Ölçülen kusur (main 63dc6618 / fdc1f23b; gerçek tarayıcı + derlenmiş denetleyici): form takip türü yerine kalem türünü
 * gönderiyordu; lookup kataloğundaki takip türü kodlarının hiçbiri profille eşleşmiyordu; `breakdown` her durumda 0'dı
 * (denetleyici `BASVURMA_HARCI`… ararken servis `application_fee`… üretiyordu); tarife yokken / eksikken yanıt
 * `success: true, estimatedFees: 0` idi. Sihirbaz panelinde "0,00 ₺" gerçek 0'dan ayırt edilemiyordu.
 *
 * Sözleşme (owner kararı 12; tutarlar S42 ile resmî 2026 tarifesinden):
 *  - Takip türü kodu (`takipTuruCode`) tek eşlemeyle masraf profiline çevrilir; çözülemezse `success:false` (sıfır DEĞİL).
 *  - Satırlar servisin ürettiği kalemlerden gelir; satırların toplamı `estimatedFees`'e eşittir.
 *  - Tarife yok / tarifede gerekli kalem yok → `success:false`. Tarifede olup bu takip türüne uygulanmayan kalem
 *    (ilamlıda peşin harç) gerçek 0'dır ve `success:true` kalır.
 *
 * İki uygulama: (1) gerçek 2026 tarife dosyası (yıl sabitlenmiş), (2) kalemi tek tek bozulabilen sahte tarife.
 */
const allowGuard: CanActivate = { canActivate: () => true };

const real = new TariffService();
const REAL_2026: Tariff = real.getTariff(2026) as Tariff;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

async function createApp(repo: ITariffRepository): Promise<INestApplication> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    controllers: [FeeEngineController],
    providers: [FeeEngineService, { provide: TARIFF_REPOSITORY, useValue: repo }],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(allowGuard)
    .compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.init();
  return app;
}

const repoOf = (tariff: Tariff | null): ITariffRepository => ({
  getTariff: () => tariff,
  getActiveTariff: () => tariff,
  getAvailableYears: () => (tariff ? [tariff.year] : []),
});

const sum = (b: Record<string, number>) => Math.round(Object.values(b).reduce((a, v) => a + v, 0) * 100) / 100;

describe('POST /fee-engine/preview — gerçek 2026 tarifesi, takip türü kodu', () => {
  let app: INestApplication;
  const preview = (body: Record<string, unknown>) => request(app.getHttpServer()).post('/fee-engine/preview').send(body);

  beforeAll(async () => {
    expect(REAL_2026).toBeTruthy(); // test BAKTIĞI tarifeyi kanıtlar
    app = await createApp(repoOf(REAL_2026));
  });
  afterAll(async () => {
    await app?.close();
  });

  it('ILAMSIZ_GENEL 10.000 TL: satırlar dolu, satırların toplamı İCRA MASRAFLARI\'na eşit (eskiden 0 / 0)', async () => {
    const res = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', debtorCount: 1 });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.breakdown).toEqual({
      basvurmaHarci: 732,
      vekaletHarci: 104,
      pesinHarc: 50, // binde beş; asgari tutar yok (492 s. Kanun m.29)
      dosyaGideri: 50,
      tebligatGideri: 300,
      vekaletPulu: 164,
    });
    expect(res.body.data.estimatedFees).toBe(1400);
    expect(sum(res.body.data.breakdown)).toBe(res.body.data.estimatedFees);
    expect(res.body.data.tariffYear).toBe(2026);
  });

  // S42: ilama dayanmayan her takipte peşin harç alacağın binde beşidir; yalnız ilamlıda alınmaz (492 s. Kanun m.29).
  it.each([
    ['ILAMSIZ_GENEL', 50],
    ['ILAMSIZ_KIRA', 50],
    ['KAMBIYO_CEK', 50],
    ['KAMBIYO_SENET', 50],
    ['ILAMSIZ_TAHLIYE', 50],
    ['ILAMLI', 0],
    ['REHIN_TASINIR', 50],
    ['REHIN_TASINMAZ', 50],
    ['IFLAS_ADI', 50],
    ['IFLAS_KAMBIYO', 50],
  ])('%s: satırlar dolu ve toplamla tutar; peşin harç %s', async (takipTuruCode, pesinHarc) => {
    const res = await preview({ principalAmount: 10_000, takipTuruCode, debtorCount: 1 });

    expect(res.body.success).toBe(true);
    const b = res.body.data.breakdown;
    expect(b.basvurmaHarci).toBe(732);
    expect(b.vekaletHarci).toBe(104);
    expect(b.vekaletPulu).toBe(164);
    expect(b.dosyaGideri).toBe(50);
    expect(b.tebligatGideri).toBe(300);
    expect(b.pesinHarc).toBe(pesinHarc);
    expect(sum(b)).toBe(res.body.data.estimatedFees);
  });

  it('0 ≠ hesaplanamadı: yapılandırmada peşin harç tanımsız olan ilamlıda 0 (success:true); NAFAKA için profil yok (success:false)', async () => {
    const ilamli = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMLI' });
    expect(ilamli.body.success).toBe(true);
    expect(ilamli.body.data.breakdown.pesinHarc).toBe(0);

    const nafaka = await preview({ principalAmount: 10_000, takipTuruCode: 'NAFAKA' });
    expect(nafaka.body.success).toBe(false);
    expect(nafaka.body.error.code).toBe('CASE_TYPE_UNRESOLVED');
    expect(nafaka.body).not.toHaveProperty('data');
  });

  it('tebligat gideri borçlu sayısıyla çarpılır (2 borçlu)', async () => {
    const res = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', debtorCount: 2 });
    expect(res.body.data.breakdown.tebligatGideri).toBe(600);
    expect(sum(res.body.data.breakdown)).toBe(res.body.data.estimatedFees);
  });

  it.each(['ASIL_ALACAK', 'FATURA', 'CEK', 'SENET', 'ILAM', 'AIDAT', 'KREDI', 'NAFAKA', 'IPOTEK', 'BANKA'])(
    'KALEM TÜRÜ "%s" takip türü yerine geçmez: sessiz 0 yok, success:false',
    async (kalemTuru) => {
      const res = await preview({ principalAmount: 10_000, caseType: kalemTuru });

      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('CASE_TYPE_UNRESOLVED');
      expect(res.body).not.toHaveProperty('data');
    },
  );

  it('takip türü hiç gönderilmezse eski varsayılana (ILAMSIZ_GENEL → 0) düşülmez: success:false', async () => {
    const res = await preview({ principalAmount: 10_000, hesapTarihi: '2026-12-15' });

    expect(res.body).toEqual({
      success: false,
      error: { code: 'CASE_TYPE_UNRESOLVED', message: 'Takip türü belirtilmedi; masraflar hesaplanamadı.' },
      // Vekâlet ücreti ayrı tarifededir: satır kaybolmaz. Maktu 12.500, takip miktarını (10.000) geçemez.
      partial: { estimatedAttorneyFee: 10_000, attorneyFee: expect.objectContaining({ hesaplandi: true, tutar: 10_000, odemeSuresindeTutar: 7_500 }) },
      cached: false,
    });
  });

  it('doğrudan profil kodu (caseType) hâlâ çalışır; takip türü kodu varsa o esastır', async () => {
    const direct = await preview({ principalAmount: 10_000, caseType: 'KIRA' });
    const viaCode = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_KIRA' });
    expect(direct.body.data.breakdown).toEqual(viaCode.body.data.breakdown);

    const conflicting = await preview({ principalAmount: 10_000, takipTuruCode: 'NAFAKA', caseType: 'ILAMSIZ' });
    expect(conflicting.body.success).toBe(false);
  });

  it('para birimi kapıları KORUNDU: dövizli kalemde oranlı satırlar hesaplanamadı, toplamlar gösterilemez; sayılar aynı', async () => {
    const tl = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', currency: 'TRY', caseCurrency: 'TRY' });
    const usd = await preview({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', currency: 'USD', caseCurrency: 'USD' });

    expect(tl.body.data.paraBirimiDurumu).toMatchObject({ durum: 'TEK_PARA_BIRIMI_TL', toplamGosterilebilir: true });
    expect(usd.body.data.paraBirimiDurumu).toMatchObject({ durum: 'TEK_PARA_BIRIMI_DOVIZ', toplamGosterilebilir: false });
    expect(usd.body.data.paraBirimiDurumu.alanlar.icraMasraflari).toEqual({ paraBirimi: null, durum: 'HESAPLANAMADI' });
    expect(usd.body.data.paraBirimiDurumu.alanlar.sonBorc).toEqual({ paraBirimi: null, durum: 'GOSTERILEMEZ' });
    expect(usd.body.data.estimatedFees).toBe(tl.body.data.estimatedFees);
  });

  it('geçersiz tutar: hata yanıtı aynen', async () => {
    const res = await preview({ principalAmount: 0, takipTuruCode: 'ILAMSIZ_GENEL' });
    expect(res.body).toEqual({
      success: false,
      error: { code: 'INVALID_INPUT', message: 'principalAmount must be greater than 0' },
      cached: false,
    });
  });
});

describe('POST /fee-engine/preview — tarife yok / eksik: "hesaplanamadı", sessiz 0 DEĞİL', () => {
  const open = async (tariff: Tariff | null) => createApp(repoOf(tariff));
  const post = (app: INestApplication) =>
    request(app.getHttpServer()).post('/fee-engine/preview').send({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', debtorCount: 1 });

  const withoutFixed = (code: string): Tariff => {
    const t = clone(REAL_2026);
    delete t.fixedFees[code];
    return t;
  };

  it('tarife hiç yok: success:false / TARIFF_NOT_FOUND, data yok (eskiden success:true, 0, yıl 2026)', async () => {
    const app = await open(null);
    try {
      const res = await post(app);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('TARIFF_NOT_FOUND');
      // Kullanıcıya görünen metin Türkçe ve "hesaplanamadı" der (eskiden İngilizce "Tariff not found for year")
      const turkiyeYili = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Istanbul', year: 'numeric' }).format(new Date());
      expect(res.body.error.message).toBe(`Tarife bulunamadı (${turkiyeYili}); masraflar hesaplanamadı.`);
      expect(res.body).not.toHaveProperty('data');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['application_fee'],
    ['poa_copy_fee'],
    ['bar_stamp_fee'],
    ['file_expense'],
  ])('tarifede %s kalemi yok: success:false / TARIFF_ITEM_MISSING (kalem sessizce 0 sayılmaz)', async (code) => {
    const app = await open(withoutFixed(code));
    try {
      const res = await post(app);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('TARIFF_ITEM_MISSING');
      // Dahili tarife kodu kullanıcıya sızmaz (günlükte kalır)
      expect(res.body.error.message).not.toContain(code);
      expect(res.body.error.message).toBe('Tarifede gerekli masraf kalemi tanımlı değil; masraflar hesaplanamadı.');
      expect(res.body).not.toHaveProperty('data');
    } finally {
      await app.close();
    }
  });

  it('tarifede peşin harç oranı kalemi yok: success:false', async () => {
    const t = clone(REAL_2026);
    delete t.rateFees['ilamsiz_pesin_harc'];
    const app = await open(t);
    try {
      const res = await post(app);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('TARIFF_ITEM_MISSING');
    } finally {
      await app.close();
    }
  });

  it('tarifede tebligat ücreti yok: success:false', async () => {
    const t = clone(REAL_2026);
    delete t.postage['NORMAL'];
    const app = await open(t);
    try {
      const res = await post(app);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('TARIFF_ITEM_MISSING');
    } finally {
      await app.close();
    }
  });

  it('kalem tarifede VAR ama bu takip türüne uygulanmıyor: gerçek 0, success:true (eksik tarife değil)', async () => {
    const t = clone(REAL_2026);
    t.fixedFees['file_expense'].appliesTo = ['KAMBIYO']; // ILAMSIZ için dosya gideri doğmaz
    const app = await open(t);
    try {
      const res = await post(app);
      expect(res.body.success).toBe(true);
      expect(res.body.data.breakdown.dosyaGideri).toBe(0);
      expect(sum(res.body.data.breakdown)).toBe(res.body.data.estimatedFees);
    } finally {
      await app.close();
    }
  });

  it('yanıttaki tarife yılı KULLANILAN tarifenin yılıdır (takvim yılı değil)', async () => {
    const t = clone(REAL_2026);
    t.year = 2031;
    const app = await open(t);
    try {
      const res = await post(app);
      expect(res.body.data.tariffYear).toBe(2031);
    } finally {
      await app.close();
    }
  });
});

describe('POST /fee-engine/preview — masraf hesaplanamasa da vekalet satırı kaybolmaz; kullanıcı metni Türkçe; metin tutar', () => {
  const post = (app: INestApplication, body: Record<string, unknown>) => request(app.getHttpServer()).post('/fee-engine/preview').send(body);

  // Kullanıcıya görünen metin: Türkçe, "hesaplanamadı" der, dahili tarife kodu (snake_case) ya da İngilizce ifade içermez
  const kullaniciMetniMi = (message: string) => {
    expect(message).toMatch(/hesaplanamadı\.$/);
    expect(message).not.toMatch(/[a-z]+_[a-z_]+/);
    expect(message).not.toMatch(/not found|unavailable|must be/i);
  };

  it('vekalet ücreti masraf profiline / tarifeye bağlı değil: hata yanıtında `partial` olarak aynı değerle gelir (10 bin ve 1 M TL)', async () => {
    const ok = await createApp(repoOf(REAL_2026));
    const eksik = await createApp(repoOf((() => { const t = clone(REAL_2026); delete t.fixedFees['file_expense']; return t; })()));
    const yok = await createApp(repoOf(null));
    try {
      for (const amount of [10_000, 1_000_000]) {
        const basarili = await post(ok, { principalAmount: amount, takipTuruCode: 'ILAMSIZ_GENEL' });
        const { estimatedAttorneyFee, attorneyFee } = basarili.body.data;
        expect(basarili.body).not.toHaveProperty('partial');

        const cases: Array<[string, INestApplication, Record<string, unknown>, string]> = [
          ['NAFAKA (profil yok)', ok, { takipTuruCode: 'NAFAKA' }, 'CASE_TYPE_UNRESOLVED'],
          ['kalem türü', ok, { caseType: 'ASIL_ALACAK' }, 'CASE_TYPE_UNRESOLVED'],
          ['takip türü yok', ok, {}, 'CASE_TYPE_UNRESOLVED'],
          ['tarifede kalem yok', eksik, { takipTuruCode: 'ILAMSIZ_GENEL' }, 'TARIFF_ITEM_MISSING'],
          ['tarife yok', yok, { takipTuruCode: 'ILAMSIZ_GENEL' }, 'TARIFF_NOT_FOUND'],
        ];
        for (const [ad, app, body, kod] of cases) {
          const res = await post(app, { principalAmount: amount, ...body });
          expect({ ad, success: res.body.success, kod: res.body.error?.code, partial: res.body.partial }).toEqual({
            ad,
            success: false,
            kod,
            partial: { estimatedAttorneyFee, attorneyFee },
          });
          expect(res.body).not.toHaveProperty('data');
        }
      }
    } finally {
      await ok.close();
      await eksik.close();
      await yok.close();
    }
  });

  it('dört hata kodunun (CASE_TYPE_UNRESOLVED, TARIFF_NOT_FOUND, FEE_PROFILE_NOT_FOUND, TARIFF_ITEM_MISSING) kullanıcı metni Türkçe ve ham tarife kodu içermez', async () => {
    const ok = await createApp(repoOf(REAL_2026));
    const eksik = await createApp(repoOf((() => { const t = clone(REAL_2026); delete t.fixedFees['bar_stamp_fee']; return t; })()));
    const yok = await createApp(repoOf(null));
    try {
      const sonuclar = [
        await post(ok, { principalAmount: 10_000, takipTuruCode: 'NAFAKA' }),
        await post(eksik, { principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL' }),
        await post(yok, { principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL' }),
      ];
      expect(sonuclar.map((r) => r.body.error.code)).toEqual(['CASE_TYPE_UNRESOLVED', 'TARIFF_ITEM_MISSING', 'TARIFF_NOT_FOUND']);
      for (const r of sonuclar) kullaniciMetniMi(r.body.error.message);

      // FEE_PROFILE_NOT_FOUND: takip türü çözüldükten sonra profilin kaybolması (servis düzeyi; HTTP'den doğal yolu yok)
      const svc = new FeeEngineService(repoOf(REAL_2026));
      await svc.onModuleInit();
      jest.spyOn(svc, 'calculateOpeningFeesDetailed').mockReturnValue({ items: [], missingTariffCodes: [], tariffFound: true, profileFound: false });
      const profilYok = svc.previewCalculation({ principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL', tariffYear: 2026, hesapTarihi: '2026-12-15' });
      expect(profilYok.error?.code).toBe('FEE_PROFILE_NOT_FOUND');
      expect(profilYok.partial).toMatchObject({ estimatedAttorneyFee: 10_000 });
      kullaniciMetniMi(profilYok.error!.message);
    } finally {
      await ok.close();
      await eksik.close();
      await yok.close();
    }
  });

  it('tutar metin olarak gelirse sayıya çevrilir: "10000" ile 10000 aynı sonuç ("10000"+0 = "100000" olmasın)', async () => {
    const app = await createApp(repoOf(REAL_2026));
    try {
      const sayi = await post(app, { principalAmount: 10_000, takipTuruCode: 'ILAMSIZ_GENEL' });
      const metin = await post(app, { principalAmount: '10000', takipTuruCode: 'ILAMSIZ_GENEL' });
      expect(metin.body.data).toEqual(sayi.body.data);
      const gecersiz = await post(app, { principalAmount: 'abc', takipTuruCode: 'ILAMSIZ_GENEL' });
      expect(gecersiz.body.error.code).toBe('INVALID_INPUT');
    } finally {
      await app.close();
    }
  });
});

describe('POST /fee-engine/preview — tarife günü ve dayanağı (S42)', () => {
  let app: INestApplication;
  const preview = (body: Record<string, unknown>) =>
    request(app.getHttpServer()).post('/fee-engine/preview').send({ principalAmount: 777_430, takipTuruCode: 'ILAMSIZ_GENEL', takipTarihi: '2026-11-20', hesapTarihi: '2026-11-20', ...body });

  // Uç yalnız normal tebligatı sorar; öteki türler aynı serviste
  const posta = (takipTarihi: string, postageType: string) =>
    app.get(FeeEngineService).previewCalculation({ principalAmount: 777.43, takipTuruCode: 'ILAMSIZ_GENEL', takipTarihi, hesapTarihi: takipTarihi, postageType });

  beforeAll(async () => {
    app = await createApp(real); // yılı seçen gerçek tarife deposu
  });
  afterAll(async () => {
    await app?.close();
  });

  it('vekâlet ücreti hesap gününün tarifesinden: 02.11.2026 ile 03.11.2026 farklı; dayanak yanıtta', async () => {
    const once = await preview({ hesapTarihi: '2026-11-02' });
    const sonra = await preview({ hesapTarihi: '2026-11-03' });
    // 600.000 x %16 + 177.430 x %15; yeni tarifede ilk dilim 800.000
    expect([once.body.data.estimatedAttorneyFee, sonra.body.data.estimatedAttorneyFee]).toEqual([122_614.5, 124_388.8]);
    expect(sonra.body.data.attorneyFee).toMatchObject({ odemeSuresindeTutar: 93_291.6, tarife: { yururluk: '2026-11-03', kaynak: expect.stringContaining('resmigazete.gov.tr') } });
  });

  it('tahsil harcı takip tutarının %4,55\'idir; masraf matraha girmez, peşin harç düşülür', async () => {
    const { data } = (await preview({})).body;
    expect(data.breakdown.pesinHarc).toBe(3_887.15);
    expect(data.tahsilHarci).toEqual({ oran: 0.0455, tutar: 35_373.07, pesinHarcDusulmus: 31_485.92 });
  });

  it('2025 takibi 2025 harçlarıyla; vekâlet ücreti yine hesap gününden', async () => {
    const { data } = (await preview({ takipTarihi: '2025-12-20' })).body;
    expect(data.tariffYear).toBe(2025);
    expect(data.breakdown).toMatchObject({ basvurmaHarci: 615.4, vekaletHarci: 87.5, tebligatGideri: 210, vekaletPulu: 138 });
    expect(data.estimatedAttorneyFee).toBe(124_388.8);
  });

  it.each([['2027-01-04', 'TARIFF_NOT_FOUND'], ['2025-03-09', 'TARIFF_ITEM_MISSING']])('takip günü %s: tarife yok / tebligat ücreti yürürlükte değil → %s; önceki tutar kullanılmaz', async (takipTarihi, kod) => {
    const { body } = await preview({ takipTarihi });
    expect([body.success, body.error.code]).toEqual([false, kod]);
    expect(body.partial.estimatedAttorneyFee).toBe(124_388.8);
  });

  it.each([
    ['2025-03-10', 'NORMAL', 210], ['2025-03-10', 'UETS', 15],
    ['2026-01-15', 'NORMAL', 210], ['2026-02-03', 'NORMAL', 210], ['2026-02-04', 'NORMAL', 265], ['2026-09-30', 'NORMAL', 265], ['2026-10-01', 'NORMAL', 300],
    ['2026-01-15', 'UETS', 15], ['2026-06-14', 'UETS', 15], ['2026-06-15', 'UETS', 20], ['2026-10-01', 'FAST', 600],
  ])('takip günü %s, %s tebligat: o gün yürürlükteki ücret %s TL (D05-07)', (takipTarihi, postageType, ucret) => {
    expect(posta(takipTarihi, postageType).data?.breakdown.tebligatGideri).toBe(ucret);
  });

  it.each([['2025-01-15', 'NORMAL'], ['2025-03-09', 'NORMAL'], ['2025-03-09', 'UETS'], ['2025-01-15', 'FAST'], ['2026-09-30', 'FAST']])('takip günü %s, %s tebligat: ücretin resmî belgesi okunamadı, hesaplanamaz (D05-07, 08)', (takipTarihi, postageType) => {
    const sonuc = posta(takipTarihi, postageType);
    expect([sonuc.success, sonuc.error?.code]).toEqual([false, 'TARIFF_ITEM_MISSING']);
  });

  it('ödeme emrindeki faiz takip miktarına girer; geçersiz gün ve asıl alacak reddedilir', async () => {
    expect((await preview({ asilAlacak: 700_000 })).body.data.estimatedAttorneyFee).toBe(124_388.8);
    for (const body of [{ hesapTarihi: '2026-02-30' }, { takipTarihi: 'dün' }, { asilAlacak: 800_000 }]) {
      expect((await preview(body)).body.error.code).toBe('INVALID_INPUT');
    }
  });

  it('tahliye takibinde maktu tahliye ücreti', async () => {
    expect((await preview({ takipTuruCode: 'ILAMSIZ_TAHLIYE' })).body.data.estimatedAttorneyFee).toBe(26_000);
  });

  it('eski tarife metnindeki asgari peşin harç uygulanmaz; tahliyeyi saymayan metin 0 değil eksik sayılır', async () => {
    const eski = clone(REAL_2026);
    eski.rateFees['ilamsiz_pesin_harc'] = { ...eski.rateFees['ilamsiz_pesin_harc'], minAmount: 120, appliesTo: ['ILAMSIZ', 'KIRA'] };
    const eskiApp = await createApp(repoOf(eski));
    try {
      const post = (takipTuruCode: string) => request(eskiApp.getHttpServer()).post('/fee-engine/preview').send({ principalAmount: 10_000, takipTuruCode });
      expect((await post('ILAMSIZ_GENEL')).body.data.breakdown.pesinHarc).toBe(50);
      expect((await post('ILAMSIZ_TAHLIYE')).body.error.code).toBe('TARIFF_ITEM_MISSING');
    } finally {
      await eskiApp.close();
    }
  });
});
