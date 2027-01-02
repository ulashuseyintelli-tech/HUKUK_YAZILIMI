// CaseModule grafiği `pdf-poppler`'ı yükler; paket Linux'ta yükleme anında process.exit(1) verir
// (CI emsali: case-create-classification.http.db-gated.integration.spec.ts).
jest.mock('pdf-poppler', () => ({
  convert: async () => {
    throw new Error('pdf-poppler is stubbed in unit tests');
  },
}));

import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as AdmZip from 'adm-zip';
import { createHash, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import * as request from 'supertest';
import { ensureDueApprover } from '../../../../test/due-create-approval-fixture';
import { SABIT_METINLER, metinOnayla } from '../../../../test/belge-metni-onayi';
import { grantClientFinance } from '../../../../test/finance-access';
import { appointFinanceApprovers } from '../../../../test/finance-approval-pair';
import { resolveTestDatabaseUrl } from '../../../../test/test-db-env';
import { addLegacyMixedDueFixture } from '../../../../test/legacy-mixed-due-fixture';
import { StorageModule } from '../../../common/storage/storage.module';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CaseModule } from '../../case/case.module';
import { ErrorLogModule } from '../../error-log/error-log.module';
import { MetricsRegistryModule } from '../../metrics-registry/metrics-registry.module';
import { PdfModule } from '../../pdf/pdf.module';
import { TakipUyapDisputeService } from '../takip-uyap-dispute.service';
import { executionOrderNoticeText } from '../official-notice-texts';
import { paymentOrderNoticeText } from '../payment-order-notice';
import { TemplateEngineModule } from '../template-engine.module';
import { extractPdfText } from './pdf-text-extract';
import { sentetikOranSatirlari, sentetikOranSil } from '../../../../test/sentetik-oran-satirlari';

// Soru 6-A: bu dosyanın konusu faiz oranı değildir; oran doğrulanmış sayılır. Kapalı durum: interest-rate-unverified spec'i.
// Ölçülen para birimi ve toplamdır. Faizli + faizsiz kalemli dosyanın durması (53-A) mixed-interest-demand testindedir.
// UYAP kodu doğrulanmamış faizde XML / UDF'in durması (soru 10-B) interest-code-unverified testindedir.
jest.mock('../interest-code-gate', () => ({ ...jest.requireActual('../interest-code-gate'), unverifiedInterestCodes: () => [] }));
jest.mock('../split-interest-sentence', () => ({ ...jest.requireActual('../split-interest-sentence'), splitInterestDemand: () => null }));
/**
 * Belge şablonu toplamı — para birimi bağlamı ve RESMÎ ÇIKTI RET KAPISI. GERÇEK HTTP + disposable PostgreSQL.
 *
 * Ölçülen kusur (main 6681b1d5): dosya kaydından üretilen belgelerde toplam, alacak kalemlerinin tutarı para birimine
 * bakılmadan toplanarak bulunuyor ve DOSYA para birimiyle etiketleniyordu. USD dosyada 10.000 USD + 5.000 EUR + 2.000 TRY
 * anapara → takip talebi / ödeme emri / icra emri / Word / PDF "17.000,00 $", XML `<Total>17000</Total><Currency>USD</Currency>`,
 * UDF `total: 17000, currency: "USD"`; aynı kalemler TRY dosyada "17.000,00 TL". Kalemleri TRY kayıtlı USD dosyada
 * satırlar "TL", toplam "10.250,00 $". Dava dilekçeleri tutarı sabit "TL" ile yazıyordu (USD dosyada "10.250 TL").
 *
 * OWNER KARARI (2026-10-03, "KARMA PARA BİRİMLİ BELGE: B"): yanlış tek toplam üreten resmî çıktı akışı REDDEDİLİR; PDF /
 * Word / XML / UDF / metin / merkezi uç gibi format seçerek atlanamaz; hata belgenin neden üretilemediğini söyler.
 * GEÇİCİ korumadır — para birimi bazında doğru resmî belge tasarımının tamamlandığı anlamına GELMEZ; tutar ÇEVRİLMEZ, kur
 * yoktur. Tek para birimli geçerli akışlar (TL ve dövizli) değişmez.
 *
 * ALTIN DEĞERLER: tek para birimli dosyaların `GOLDEN` parmak izleri bu değişiklikten ÖNCEKİ kodla (main 6681b1d5) üretildi;
 * yani "aynı" iddiası düzeltmesiz kodla da geçer. Belge şablonu bilinçli olarak değiştirilirse düşen karşılaştırmadaki alınan
 * değerlerle güncellenir. Parmak izine girmeyenler: üretim zamanı (XML `CreatedAt`, UDF `createdAt` / imza zamanı, DOCX
 * PDF PARMAK İZLERİ (`pdf:*` ve `MERKEZI_*.pdf`) 2026-10-05'te bilinçli olarak güncellendi (PR: belge PDF'lerinde Türkçe harfler):
 * standart Courier yerine gömülü Roboto → PDF içerik akışı değişti. Aynı koşuda metin / XML / UDF / Word / dilekçe parmak izleri
 * ve yanıt biçimi DEĞİŞMEDİ (düşen 4 testte yalnız `pdf` anahtarları farklıydı). Yeni değerler yerelde ve CI'da bağımsız olarak
 * aynı çıktı (Windows = Linux). PDF metninin doğruluğu template-engine-pdf-turkish.spec.ts'te ayrıca sınanır.
 * `pdf:odeme-emri` / `pdf:icra-emri` ayrıca ızgara düzeltmesiyle (template-pdf-text-grid.ts: ara sütunlar artık kırılabilir, dinamik
 * uzun satır sayfa içinde kalır) yeniden güncellendi: görünüm aynı, pdfmake o satırlarda metni kelime kelime yazar → içerik akışı baytları farklı.
 * `metin / word / pdf:odeme-emri` 30.12.2026'da bilinçli olarak güncellendi: ödeme emrine takip talebindeki faiz isteği eklendi (İİK m.60/2-1).
 * `metin / word / pdf:icra-emri` 31.12.2026'da aynı nedenle güncellendi. Eklenen yalnız o cümledir: `metin:icra-emri isteksiz` satırı,
 * cümle çıkarılınca metnin önceki parmak izini verdiğini her koşuda ölçer. XML / UDF ve öteki belgeler DEĞİŞMEDİ.
 * `docProps/core.xml`, PDF bilgi sözlüğü) ve dilekçelerdeki günün tarihi. Faiz oranı günden bağımsız
 * sabitlendi (TRY %24 oran satırından, döviz %9 kalemdeki sözleşme oranından); belge üretim yolunun geri kalanı gerçektir.
 */
const TEST_DB_URL = resolveTestDatabaseUrl(process.env);
if (process.env.CI && !TEST_DB_URL) {
  throw new Error('TEMPLATE-TOTALS-CURRENCY DB gate blocked: CI requires an approved TEST_DATABASE_URL.');
}
const describeWithDisposableDb = TEST_DB_URL ? describe : describe.skip;

const PRODUCTION_VALIDATION_OPTIONS = { whitelist: true, forbidNonWhitelisted: true, transform: true } as const;

/** JwtStrategy → validateUser sözleşmesi: req.user DB'den okunan tam User satırı; pasif kullanıcı reddedilir. */
class DbUserIdentityGuard implements CanActivate {
  constructor(private readonly db: () => PrismaClient) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();
    const user = await this.db().user.findUnique({
      where: { id: String(req.headers['x-test-user-id']) },
      include: { tenant: true },
    });
    if (!user || !user.isActive) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** PDF içerik akışları (sıkıştırması açılmış). Üretim zamanı ve belge kimliği akışların DIŞINDA (bilgi sözlüğünde) durur. */
function pdfContentStreams(pdf: Buffer): string {
  const raw = pdf.toString('latin1');
  const streams: string[] = [];
  const marker = /(?<!end)stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(raw))) {
    const start = match.index + match[0].length;
    const dictionary = raw.slice(raw.lastIndexOf('<<', match.index), match.index);
    const length = /\/Length (\d+)/.exec(dictionary);
    if (!length || !dictionary.includes('/FlateDecode')) throw new Error(`Beklenmeyen PDF akış sözlüğü: ${dictionary}`);
    const end = start + Number(length[1]);
    streams.push(inflateSync(pdf.subarray(start, end)).toString('latin1'));
    marker.lastIndex = end;
  }
  if (streams.length === 0) throw new Error('PDF içerik akışı bulunamadı');
  return streams.join('\n--akis--\n');
}

/** DOCX girdileri: `docProps/core.xml` (oluşturma / değiştirme zamanı) dışındaki HER girdi, adıyla birlikte. */
function docxEntries(docx: Buffer, normalize: (text: string) => string = (text) => text): string {
  const entries = new AdmZip(docx)
    .getEntries()
    .filter((entry) => !entry.isDirectory && entry.entryName !== 'docProps/core.xml')
    .map((entry) => `${entry.entryName}\n${normalize(entry.getData().toString('utf8'))}`)
    .sort();
  if (!entries.some((entry) => entry.startsWith('word/document.xml\n'))) throw new Error('DOCX gövdesi bulunamadı');
  return entries.join('\n--girdi--\n');
}

const normalizeXml = (xml: string): string => xml.replace(/<CreatedAt>[^<]*<\/CreatedAt>/g, '<CreatedAt>ZAMAN</CreatedAt>');

const normalizeUdf = (udf: Record<string, any>): string =>
  JSON.stringify({ ...udf, createdAt: 'ZAMAN', signature: udf.signature ? { ...udf.signature, timestamp: 'ZAMAN' } : udf.signature });

const DOCUMENT_KINDS = ['takip-talebi', 'odeme-emri', 'icra-emri'] as const;
const PETITION_KINDS = ['itirazin-iptali', 'tasarrufun-iptali', 'dolandiricilik'] as const;
const REJECTION_CODE = 'BELGE_TOPLAMI_PARA_BIRIMI_GECERSIZ';

type Fingerprints = Record<string, string>;

// Bu değişiklikten ÖNCEKİ kodla (main 6681b1d5) üretilen parmak izleri — bkz. dosya başındaki not.
// F08 R03 PR-8 (§3.18): yalnız takip talebi Word + PDF parmak izleri (TRY, USD ve merkezi uç; 8 değer)
// yenilendi. Bu düzenekte alacaklı adresi çözümleyiciden "Sokak, İlçe/İl" olarak gelir; eski çıktı
// ilçe / ili ikinci kez ekliyordu, yenisi bir kez yazar. Tutar satırları ve diğer 19 çıktı aynıdır;
// metin kanıtı: template-engine-creditor-address-once-f08.spec.ts.
// R06b YR-1: icra emri artık ilam bilgisi olmadan üretilmiyor; düzenek dosyasına ilam kaydı eklendi ve YALNIZ `*:icra-emri`
// değerleri (ilam satırı boşken dolu oldu) yenilendi. Takip talebi, ödeme emri, dilekçe ve merkezi uç değerleri aynıdır.
// R06b denetim düzeltmesi: ilam kaydı olan düzenek dosyasında takip yolu artık seçilidir. `metin:*` yanıtı ve dataHash takip
// seçiminin dayanağını da taşıdığı için YALNIZ bu 8 değer yenilendi; XML / PDF / Word / DOCX belge değerlerinin hepsi aynıdır.
// Owner 25.12.2026 (oran tek kaynaktan): yenilenen yalnız dört değer — USD takip talebi PDF'i (iki yerde; sözleşme oranı artık
// "YASAL" diye basılmaz) ve iki `dataHash` (oran satırı ve tarihi önbellek anahtarına girer). Metin / XML / UDF / Word
// değerleri DEĞİŞMEDİ; faiz bölümü `previousInterest` ile eski yazıma çevrilerek karşılaştırılır.
// Birleştirme (28.12.2026): anahtar hem takip seçiminin dayanağını hem oran satırını taşır; YALNIZ iki `dataHash` yenilendi, belgeler aynıdır.
// R06 BELGE (28.12.2026, H-05): döviz belgesine kur, Türk Lirası karşılığı ve talep biçimi girdi. Yenilenen: USD PDF değerleri (akış geri
// çevrilemez) ve iki `dataHash`; metin / XML / UDF / Word değerleri DEĞİŞMEDİ, eklenen satırlar `previousInterest` ile çıkarılıp karşılaştırılır.
// 01.01.2027: Örnek 7 ihtarına Yönetmelik m. 29/1-b, d ve f eklendi; yalnız iki ödeme emri PDF değeri yenilendi, öteki biçimler ihtar geri çevrilince eski değeriyle aynı.
// S44 (31.12.2026): ihtar paragrafı ve icra emri örnek numarası değişti. Yenilenen: ödeme / icra emri PDF'leri (4 değer; akış geri çevrilemez);
// metin ve Word değerleri DEĞİŞMEDİ, yeni paragraf `previousNotice` ile eski yazımına çevrilip karşılaştırılır.
// R06i (31.12.2026): şablonlar Türkçe harfle yazıldı, imza bölünmez, dilekçe tutarı kuruşuyla ve icra dosya numarası boş yeriyle basılır. Yenilenen:
// ödeme / icra emri PDF'leri (4 değer) ve iki `dataHash`; metin, Word, UDF ve dilekçeler eski yazımına çevrilip DEĞİŞMEYEN değerle karşılaştırılır.
// Bağımsız denetim (01.01.2027): ödeme / icra emrine daire hesabı satırı girdi, takip talebinin 9. maddesindeki fazla ": " kalktı. Yenilenen: PDF
// değerleri (akış geri çevrilemez) ve iki `dataHash`; metin / XML / UDF / Word DEĞİŞMEDİ, eklenen satırlar çıkarılıp eski değerle karşılaştırılır.
// Satır bölünmezliği (01.01.2027, 4b86e78a6): takip talebinin kısa tablo satırları sayfa sonunda bölünmez. Yenilenen yalnız takip talebi Word ve PDF
// değerleri (TRY, USD ve merkezi uç; 8 değer). Ölçüm: yalnız o değişiklik geri alınınca 20 testin hepsi eski değerlerle geçti; Word XML'inden
// `<w:trPr><w:cantSplit/></w:trPr>` çıkarılınca eski XML birebir çıktı; PDF'in metni, sözcük yerleri ve sayfa sayısı eskisiyle aynıdır.
const GOLDEN: Record<string, Fingerprints> = {
  TRY: {
    'metin:takip-talebi': 'b625ec6b94555844dba26bf0ab28282723f4d395d0bf5ce0549ac61938133d80',
    'xml:takip-talebi': '748af6bee6a5e6b2a830c4f3e782340b4ea9400de39401fe80550146560be339',
    'udf:takip-talebi': '34b0d9a4052113c6e7e14a863569ba120de68ee0875238ed58d4138db1c0c705',
    'word:takip-talebi': '232de980a35b6f27094619c85fece4f684fa9e9723e67779bf9b5bcfa70ee392',
    'pdf:takip-talebi': 'b7bfed3d9e284f12d5c7bc58d64cbbb4903edb3a769019aa4253944bbf6949eb',
    'metin:odeme-emri': '71afc8f1f9c1df4d3198344f8e73e3b7db59746774063206b7424d83c8b73b2b',
    'xml:odeme-emri': '90e84aa80dd755cd24ca2abb3dd4d300e11f5b6abcd882535ff5b3b47050af42',
    'udf:odeme-emri': '8eb1b05f9f388c0d40c7eb6369149d021d2dbd0c3cb5274ee21c4cc86bcc133d',
    'word:odeme-emri': 'a4668c55d17dd50e8df8d4be4e1417496c27f8c7e648a228d658184c9561aa83',
    'pdf:odeme-emri': '58ecd9fe39af940a8979ac5df079f14762465cb5300e15f7d3e91a26b2323dc4',
    'metin:icra-emri isteksiz': '362b667994af255b09c51e0ea09f40d51f029272fead63f6f6e6e2bbcee0803d',
    'metin:icra-emri': '4aaa26c7246b8222db15924ded4229615ef4d2eee9996bca1bcedf7c787d3d7f',
    'xml:icra-emri': '0c3c5d4180bf7ba8a9de12023b4f198c5d90326ffe4c539654e9ac97240bcedc',
    'udf:icra-emri': '80ddadc9caa3e3e7cb4989c055ff471ab35e269517ffd5b9cddca1c2d8fd0c15',
    'word:icra-emri': '79c251cae420549c4008efa3fad1e8a835f0415c86acc7349b974b9b9af53866',
    'pdf:icra-emri': '2702424a46ba3d9e42f4d9e4852c6cf38eedb024967297d5813431ad7693a266',
    'dilekce:itirazin-iptali': '4b99d48c12b168d5a2c1c7ee6692405fc606e2b398fefd6a88f7a7da298c95bb',
    'dilekce-word:itirazin-iptali': 'c1e9ca87149b327a84c4d2b439f14230db336077cfd37dd0480b4826f2ea1e6a',
    'dilekce:tasarrufun-iptali': '4128d2a923c85caee93154fff48ceea03b67c8b2e5ff703b108f32ab1a31e24c',
    'dilekce-word:tasarrufun-iptali': '98c46543abc6bfcf9de5ddaa8888d678d7dfe8566098f72e6d9c9f8b3204d64e',
    'dilekce:dolandiricilik': '8939fa661d51811d09d9931dc03a7179a45f0ee84f4b0b19a3ab6e499868e6f4',
    'dilekce-word:dolandiricilik': '4043761f4b0b7eb6e520ddf87758bbaac18c93e69e91f0476de063d3cf407c2e',
  },
  USD: {
    'metin:takip-talebi': 'f42401733809d376aac211c8f8de33e767073960734296660c909595f708d79d',
    'xml:takip-talebi': 'e5d3bca85539adb304bf6a7ff3edf7c7b0bed708325b0491fe234da329a09686',
    'udf:takip-talebi': 'c827a12a4b4bce1240033962e6dd98f96e524ef26c3bfbf1026ae5561c52946e',
    'word:takip-talebi': 'c2d4af6fd60f646fd36b258f8f527581749dec53cd1ca0e0b639ca8de6280273',
    'pdf:takip-talebi': '4f1d45ab4141cfcd3fd761fe4fe499e64f88ddf6a2396b48bd10b2fef493e445',
    'metin:odeme-emri': '37e9b3151d4c82faa7e0942eff0c79a9ca070b9f2108c826f3c6d8df89139874',
    'xml:odeme-emri': 'a3cf7b647d76b911ae2c8579b1207203028ac94fe826df5b85f6b1f46e0a56ed',
    'udf:odeme-emri': 'dd6f8fa32da9c0f4c8a06711c5a37abb160e2edb612f41e66bf5fd3141a5f898',
    'word:odeme-emri': 'cff890a1b7e08dac57cbf24f914cd91f6faeda68c71507303b42dd1daabc0574',
    'pdf:odeme-emri': '7e602883fa56f6c9e9ec3b2ca6f4feae58053bf3053b60d132db25fcdfa36ac9',
    'metin:icra-emri isteksiz': '1077934667ae8d708676b9043089a1b477f35fdad9084ded43bd3262797c528d',
    'metin:icra-emri': 'e1d9d20a797b7a0b384b7cf67766252f05bf7f889d0f1a621fbd1bbd8cb30a54',
    'xml:icra-emri': 'ccfd694d6faef4e60034db9835f208ceb94eba7cb12a66f3f166dfd244ffd58b',
    'udf:icra-emri': 'd8bcedca60d5aefa77d51f0e21e3fded18060b8cd3621c3151abd2c8557a9ef3',
    'word:icra-emri': '5933e091574c7f0fe9165368785cf478e1ee50bd4a67a066136a46cb8ef67d3d',
    'pdf:icra-emri': '99ae7c9fbe30e3ae38a479e90cc6a44cad429b79367ca262c1dca2ba263d026e',
  },
  MERKEZI_TRY: {
    'xml': '668b810b9e8b1e53bb5d2ca42fd8bfc25ecbd3bfcbca987811e8767ae7e65570',
    'docx': '232de980a35b6f27094619c85fece4f684fa9e9723e67779bf9b5bcfa70ee392',
    'pdf': 'b7bfed3d9e284f12d5c7bc58d64cbbb4903edb3a769019aa4253944bbf6949eb',
    // ÖLÇÜM GEREKİR (ortak birleştirme): iki tarafın değişikliği birlikte yeni değer verir; aşağıdaki HEAD tarafının değeridir
    'dataHash': '875aac9b26962304',
  },
  MERKEZI_USD: {
    'xml': '3589ba273c4483db8565759cc16171e608354027f69fdad1050a1d421af10974',
    'docx': 'c2d4af6fd60f646fd36b258f8f527581749dec53cd1ca0e0b639ca8de6280273',
    'pdf': '4f1d45ab4141cfcd3fd761fe4fe499e64f88ddf6a2396b48bd10b2fef493e445',
    // ÖLÇÜM GEREKİR (ortak birleştirme): iki tarafın değişikliği birlikte yeni değer verir; aşağıdaki HEAD tarafının değeridir
    'dataHash': 'f5416e78c6cecf8d',
  },
};

describeWithDisposableDb('Belge şablonu toplamı — resmî çıktı ret kapısı (HTTP + disposable PostgreSQL)', () => {
  jest.setTimeout(300_000);

  let prisma: PrismaClient;
  let app: INestApplication;
  let tenantId: string;
  let adminId: string;
  let otherAdminId: string;
  let otherTenantId: string;
  let debtorId: string;
  let executionOfficeId: string;
  let clientId: string;
  let lawyerId: string;
  const suffix = randomUUID().slice(0, 8);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: TEST_DB_URL } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        StorageModule,
        ErrorLogModule,
        MetricsRegistryModule,
        CaseModule,
        TemplateEngineModule,
        PdfModule,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new DbUserIdentityGuard(() => prisma))
      // Burada ölçülen, belgenin baytı baytına aynı kaldığıdır. Düzenek dosyasında faiz kaleme yazılı değildir; UYAP farkı
      // kapısı (soru 23-A) bu dosyayı haklı olarak durdurur ve takip-uyap-dispute HTTP testinde ölçülür.
      .overrideProvider(TakipUyapDisputeService)
      .useValue({ assertSettled: async () => undefined })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe(PRODUCTION_VALIDATION_OPTIONS));
    await app.init();

    tenantId = `test-ci-tpltot-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: 'CI TPLTOT', slug: tenantId } });
    // Yasal %24: altın değerlerin ölçüldüğü oran. Satır kimliği belgeye ve veri parmak izine girer; her koşuda aynı olmalı.
    await sentetikOranSatirlari(prisma, tenantId, { LEGAL_3095: 24 });
    await prisma.rateSchedule.updateMany({ where: { tenant: { tenantId } }, data: { id: 'tpltot-yasal-24' } });
    const admin = await prisma.user.create({
      data: { tenantId, email: `admin-${suffix}@example.test`, name: 'admin', surname: 'TPLTOT', role: 'ADMIN' },
    });
    adminId = admin.id;
    await metinOnayla(prisma, tenantId, adminId, ...SABIT_METINLER); // resmî ihtar ve işlemiş faiz metni onaylı büro; onaysız hâli belge-metni-onayi testinde
    debtorId = (await prisma.debtor.create({ data: { tenantId, type: 'COMPANY', name: 'Borçlu Ticaret A.Ş.' } as never })).id;
    executionOfficeId = (
      await prisma.executionOffice.create({ data: { tenantId, name: 'İstanbul 5. İcra Dairesi', city: 'İstanbul', uyapCode: '1055' } })
    ).id;
    clientId = (
      await prisma.client.create({
        data: { tenantId, type: 'INDIVIDUAL', displayName: 'Ayşe Alacaklı', firstName: 'Ayşe', lastName: 'Alacaklı', address: 'Bahariye Cad. No:1', district: 'Kadıköy', city: 'İstanbul' } as never,
      })
    ).id;
    // Karma kayıt kalemini gerçek onaydan geçirir: dosyayı açan görür, onaylayan ayrı kişi mali yetki sahibidir (soru 17-B, 51-B).
    await grantClientFinance(prisma, tenantId, adminId, clientId);
    await appointFinanceApprovers(prisma, tenantId, await ensureDueApprover(prisma, tenantId, adminId), clientId);
    lawyerId = (
      await prisma.lawyer.create({
        data: { tenantId, name: 'Ada', surname: 'Vekil', barNumber: '12345', barCity: 'İstanbul', address: 'Moda Cad. No:2 Kadıköy / İstanbul', phone: '02160000000' } as never,
      })
    ).id;

    otherTenantId = `test-ci-tpltot-diger-${suffix}`;
    await prisma.tenant.create({ data: { id: otherTenantId, name: 'CI TPLTOT DIGER', slug: otherTenantId } });
    const otherAdmin = await prisma.user.create({
      data: { tenantId: otherTenantId, email: `diger-${suffix}@example.test`, name: 'diger', surname: 'TPLTOT', role: 'ADMIN' },
    });
    otherAdminId = otherAdmin.id;
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
    for (const id of [tenantId, otherTenantId]) {
      await prisma.auditLog.deleteMany({ where: { tenantId: id } }).catch(() => undefined);
      await sentetikOranSil(prisma, [id]);
      await prisma.tenant.deleteMany({ where: { id } }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  const http = () => request(app.getHttpServer());
  const post = (path: string, body: object, userId: string = adminId) => http().post(path).set('x-test-user-id', userId).send(body);
  const get = (path: string, userId: string = adminId) => http().get(path).set('x-test-user-id', userId);
  /** İkili gövde (PDF / DOCX) — hata yanıtı JSON olduğundan gövde Buffer'dan çözülür. */
  const getBinary = (path: string, userId: string = adminId) => get(path, userId).responseType('blob');
  /** Metin gövdeli yanıt (XML): superagent bu içerik türünü kendiliğinden metne çevirmez. */
  const getText = (path: string, userId: string = adminId) =>
    get(path, userId)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
      });

  const principal = (amount: number) => ({ type: 'PRINCIPAL', description: 'Asıl alacak', amount, dueDate: '2026-01-15', interestStartDate: '2026-02-01' }); // başlangıcı yazılmamış kalemde hesap motoru da belge de durur
  /** Döviz alacağa TL oranı uygulanmaz (kaynakta döviz satırı yok); sözleşme oranı kalemde yazılıdır. */
  const contractual = (amount: number) => ({ ...principal(amount), interestTypeCode: 'CONTRACTUAL', interestRate: 9 });
  const principalOf = (currency: string, amount: number) => (currency === 'TRY' ? principal(amount) : contractual(amount));
  const expense = (amount: number) => ({ type: 'EXPENSE', description: 'Masraf', amount, dueDate: '2026-01-15', interestAccrualStatus: 'NO_INTEREST', noInterestReason: 'Sentetik gerekçe' }); // 69-A: faiz durumu yazılı olmalı

  const FX_CLAIM = { fxClaimForm: 'AYNEN_ODEME', fxRateType: 'EFEKTIF_SATIS', fxRate: 40, exchangeDate: new Date('2026-02-01T00:00:00.000Z'), fxRateSource: 'Sentetik kur listesi' };
  /** Dosya numarası büro içinde tekildir; belgeye girdiği için sabittir (büro her koşuda yenidir). */
  const openCase = async (fileNumber: string, body: Record<string, unknown>): Promise<string> => {
    const res = await post('/cases', {
      fileNumber,
      type: 'GENERAL_EXECUTION',
      interestType: 'YASAL',
      startDate: '2026-02-01',
      executionOfficeId,
      creditors: [{ id: clientId, type: 'INDIVIDUAL', name: 'Ayşe Alacaklı' }],
      lawyers: [{ id: lawyerId, name: 'Ada', surname: 'Vekil' }],
      caseDebtors: [{ debtorId, role: 'ASIL_BORCLU' }],
      ...body,
    });
    expect({ fileNumber, status: res.status, message: res.body?.message }).toEqual({ fileNumber, status: 201, message: undefined });
    // Dövizli belge kur bilgisi olmadan üretilmez (H-05); kur ve karşılık sentetiktir
    const dues = (body.dues ?? []) as Array<{ amount: number }>;
    if (body.currency === 'USD') {
      await prisma.case.update({
        where: { id: res.body.id },
        data: { ...FX_CLAIM, fxClaimForm: (body.fxClaimForm as string) ?? FX_CLAIM.fxClaimForm, fxTlEquivalent: dues.reduce((sum, due) => sum + due.amount, 0) * FX_CLAIM.fxRate },
      });
      // Döviz alacağının oranı yazılı kaynağıyla kayıtlıdır; kaynaksız oranda hesap motoru da belge de durur
      await prisma.claimItem.updateMany({
        where: { caseId: res.body.id, itemType: 'PRINCIPAL' },
        data: { interestRateSchedule: [{ kind: 'AKDI', currency: 'USD', validFrom: '2026-01-01', validTo: null, annualRatePercent: 9, sourceReference: 'Sentetik sözleşme m.1' }] },
      });
    }
    // İlam kaydı olan dosyada takip yolu seçili olmalıdır; seçim çıktıyı değiştirmez (ilamsız dosya da böyle basılırdı)
    await prisma.case.update({ where: { id: res.body.id }, data: { proceedingType: 'GENERAL_EXECUTION' } });
    // İcra emri ilam bilgisi olmadan üretilmez (YR-1); burada sınanan toplam ve biçim olduğundan ilam tamdır
    await prisma.caseJudgment.create({
      data: { tenantId, caseId: res.body.id, courtName: 'Sentetik 1. Asliye Hukuk Mahkemesi', caseNo: '2025/1', decisionNo: '2025/2', decisionDate: new Date('2025-12-01') },
    });
    return res.body.id as string;
  };

  /** FR-7 öncesi karma kayıt; belge ret sözleşmesi aynen sınanır. */
  const addDue = async (caseId: string, due: Record<string, unknown>, currency: string) => {
    await addLegacyMixedDueFixture(prisma, post, caseId, { ...due, description: `${currency} kalem` }, currency, adminId, app);
  };

  /** Dilekçeler günün tarihini basar; parmak izinden çıkarılır. */
  const withoutToday = (text: string): string => text.split(new Date().toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' })).join('BUGUN');

  /**
   * Düzenek dosyası ilamsız seçili ve ilam kayıtlıdır: takip talebi / ödeme emri yanıtı yalnız takip yolu uyarısını taşır
   * (R06d 21/a). Uyarı sınanıp ayrılır; belgenin kendisi eski parmak iziyle AYNEN karşılaştırılır.
   */
  const withoutPathWarning = <T extends object>(kind: string, body: T): Omit<T, 'pathWarnings'> => {
    const { pathWarnings, ...document } = body as T & { pathWarnings?: string[] };
    expect({ kind, pathWarnings }).toEqual({ kind, pathWarnings: kind === 'icra-emri' ? undefined : [expect.stringContaining('ilam kaydı var')] });
    return document as Omit<T, 'pathWarnings'>;
  };

  /**
   * Faiz bölümünü 25.12.2026 öncesi yazımına çevirir; böylece GOLDEN değerleri DEĞİŞMEDEN "faiz dışında her bayt aynı"
   * iddiasını sınar. Eski yazım: metin / XML / UDF kayıtlı açıklamayı ("değişen oranlarda yasal faizi…"), Word ve PDF oran
   * cümlesini basardı; yeni yazımda beşi aynı cümleyi basar ve o cümle burada bir kez aranır. PDF akışı geri çevrilemez:
   * USD takip talebi PDF'inin parmak izi yenilendi, faiz cümlesi metinden ayrıca okunur.
   */
  const NEW_CLAUSE: Record<string, string> = { TRY: 'YILLIK %24,00 (YASAL) değişen oranlarda', USD: 'YILLIK %9,00 (SÖZLEŞME) (USD) sabit oranda' };
  /**
   * S44 (31.12.2026): ihtar paragrafı kanun metnine göre yenilendi. Yeni paragraf belgede bir kez aranıp eski yazımına çevrilir; böylece
   * GOLDEN değerleri değişmeden "ihtar dışında her bayt aynı" iddiası sınanır. PDF akışı geri çevrilemez, o değerler yenilendi.
   */
  const NOTICES: Record<string, [string, string]> = {
    'odeme-emri': [paymentOrderNoticeText('ILAMSIZ'), 'Yukarda yazili borcun ve takip giderlerinin isbu odeme emrinin tebliginden itibaren 7 gun icinde odenmesi, borca itiraziniz varsa ayni sure icinde icra dairesine bildirmeniz, mal beyaninda bulunmaniz, aksi halde hapisle tazyik olunacaginiz, borcun odenmemesi ve itiraz edilmemesi halinde cebri icraya devam edilecegi ihtar olunur.'],
    'icra-emri': [executionOrderNoticeText('PARA'), 'Yukarda yazili ilam alacaginin ve takip giderlerinin isbu icra emrinin tebliginden itibaren 7 GUN icinde odenmesi, bu sure icinde borcun odenmemesi halinde cebri icraya devam edilecegi ve mal beyaninda bulunmaniz gerektigi ihtar olunur.'],
  };
  /** R06i (31.12.2026): ödeme / icra emri şablonu Türkçe harflerle yazılır ve daire adına ikinci "müdürlük" eklenmez; eski yazıma çevrilir. */
  const ESKI_YAZIM: Array<[string, string]> = [
    ['İstanbul 5. İcra Dairesi', 'İstanbul İstanbul 5. İcra Dairesi MUDURLUGU'],
    ['ÖDEME EMRİ', 'ODEME EMRI'], ['İCRA EMRİ', 'ICRA EMRI'], ['(ÖRNEK', '(ORNEK'], ['VEKİLİ  ', 'VEKILI  '], ['BORÇLU  ', 'BORCLU  '], ['ALACAĞIN TUTARI', 'ALACAGIN TUTARI'], ['DAYANAK İLAM', 'DAYANAK ILAM'],
    ['Tebliğ Tarihi', 'Teblig Tarihi'], ['İcra Müdürü', 'Icra Muduru'], ['İmza - Mühür', 'Imza - Muhur'],
  ];
  /** Ödeme / icra emrine eklenen daire hesabı satırları (01.01.2027, İİK m. 24, 58, 60); bir kez aranıp çıkarılır. */
  const withoutAccount = (text: string): string => {
    const block = text.startsWith('<')
      ? /<w:p>(?:(?!<\/w:p>).)*ÖDEME HESABI    : \.{30}<\/w:t>(?:(?!<\/w:p>).)*<\/w:p><w:p>(?:(?!<\/w:p>).)*IBAN: TR\.{32}<\/w:t>(?:(?!<\/w:p>).)*<\/w:p><w:p>(?:(?!<\/w:p>).)*<w:t[^>]*> ?<\/w:t>(?:(?!<\/w:p>).)*<\/w:p>/
      : /ÖDEME HESABI    : \.{30}\n {18}IBAN: TR\.{32}\n\n/;
    if (text.split(block).length !== 2) throw new Error('Ödeme hesabı bir kez bulunmalı');
    return text.replace(block, '');
  };
  const previousNotice = (kind: string, present_: string): string => {
    if (!NOTICES[kind]) return present_;
    const text = withoutAccount(present_);
    const present = NOTICES[kind][0];
    if (text.split(present).length !== 2) throw new Error(`İhtar paragrafı bir kez bulunmalı: ${kind}`);
    return ESKI_YAZIM.reduce((eski, [yeni, once]) => eski.split(yeni).join(once), text.replace(present, () => NOTICES[kind][1]));
  };
  /** İmza bölümü artık sayfa sonunda bölünmez ve ad ile unvan ayrı satırdır (R06i); eski yazıma çevrilir. */
  const previousSignature = (text: string): string =>
    text.replace(/<w:keep(?:Next|Lines)\/>/g, '').replace(/<w:pPr><\/w:pPr>/g, '').replace(/<\/w:t><\/w:r><w:r>(?:(?!<w:br\/>|<\/w:r>).)*<w:br\/><w:t xml:space="preserve">Alacaklı veya Vekilinin İmzası/g, () => '\nAlacaklı veya Vekilinin İmzası');
  async function previousInterest(caseId: string) {
    const { currency, interestDescription } = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    const code = String(currency);
    const description = String(interestDescription);
    const rate = code === 'TRY' ? 24 : 9;
    expect(description).toBe('değişen oranlarda yasal faizi ile birlikte tahsili talebidir.'); // sistemin hazır cümlesi: yeni belgede basılmaz
    // H-05: döviz belgesine eklenen üç satır ve ödeme cümlesi çıkarılır; geri kalan her bayt eski değerle karşılaştırılır
    const FX_LINES = /\nTürk Lirası karşılığı: 410\.000,00 TL\nKur: 1 USD = 40,0000 TL \(01\.02\.2026 günlü efektif satış kuru; kaynak: Sentetik kur listesi\)\nTalep biçimi: [^\n]+/g;
    const FX_STATEMENT = ' Alacağın aynen ABD Doları olarak ödenmesi talebidir.';
    const once = (text: string, pattern: RegExp | string): string => {
      if (code === 'TRY') return text;
      if (text.split(pattern).length !== 2) throw new Error(`Döviz bilgisi bir kez bulunmalı: ${pattern}`);
      return text.replace(pattern, '');
    };
    const FX_PARAGRAPHS = /(?:<w:p>(?:(?!<\/w:p>).)*<w:t[^>]*>(?:Türk Lirası karşılığı: 410\.000,00 TL|Kur: 1 USD = 40,0000 TL [^<]+|Talep biçimi: [^<]+)<\/w:t>(?:(?!<\/w:p>).)*<\/w:p>){3}/;
    /** Eski takip talebi Word'ünde karşılığın yeri noktayla boştu; üç satır o satıra geri çevrilir. */
    const dottedLine = (text: string): string => {
      if (code === 'TRY') return text;
      if (text.split(FX_PARAGRAPHS).length !== 2) throw new Error('Word döviz satırları bir kez bulunmalı');
      return text.replace(FX_PARAGRAPHS, (three) => `${three.split('</w:p>')[0].replace(/Türk Lirası karşılığı: 410\.000,00 TL/, '(Takip tarihindeki TL karşılığı: .............. TL)')}</w:p>`);
    };
    const sentence = (text: string, previous: string): string => {
      const present = `(${NEW_CLAUSE[code]}) faizi ile tahsili talebidir.`;
      if (text.split(present).length !== 2) throw new Error(`Faiz cümlesi bir kez bulunmalı: ${present}`);
      return text.replace(present, () => `(${previous}) faizi ile tahsili talebidir.`);
    };
    /** Word takip talebi artık PDF ile aynı satırları basar: borçlu numarasız, masrafın günü yazılı (01.01.2027); eski yazıma çevrilir. */
    const previousRows = (text: string): string => {
      for (const row of ['>Borçlu Ticaret A.Ş.', ' Masraf (15.01.2026)<', '>HACİZ<']) if (text.split(row).length !== 2) throw new Error(`Word satırı bir kez bulunmalı: ${row}`);
      return text.replace('>Borçlu Ticaret A.Ş.', '>1-Borçlu Ticaret A.Ş.').replace(' Masraf (15.01.2026)<', ' Masraf<').replace('>HACİZ<', '>: HACİZ<');
    };
    const wordBody = (kind: string, text: string, yearly: number): string =>
      kind === 'takip-talebi' ? previousRows(sentence(once(text, FX_STATEMENT), `YILLIK %${yearly},00 (YASAL) değişen oranlarda`)) : text;
    const withoutFxClaim = ({ fxClaim, ...data }: Record<string, any>) => {
      expect(fxClaim?.tlEquivalent).toBe(code === 'TRY' ? undefined : 410_000);
      // Düzeneğe sonradan yazılan başlangıç günü kalem satırına da girer; eski değerde yoktu
      return { ...data, claimItems: data.claimItems.map(({ interestStartDate, ...item }: Record<string, any>) => (expect([undefined, '2026-02-01']).toContain(interestStartDate), item.interestType === 'CONTRACTUAL' ? { ...item, interestType: 'YASAL' } : item)) };
    };
    const withoutStartDates = (xml: string): string => {
      expect(xml.match(/<InterestStartDate>[^<]*<\/InterestStartDate>/g)).toEqual(['<InterestStartDate>2026-02-01</InterestStartDate>']);
      expect(xml).toContain('<StartDate>2026-02-01</StartDate>');
      return xml.replace(/\n\s*<InterestStartDate>[^<]*<\/InterestStartDate>/, '');
    };
    return {
      text: (kind: string, body: { content: string }) => {
        const content = previousNotice(kind, once(body.content, FX_LINES));
        const title = (body as { title?: string }).title;
        return { ...body, ...(kind === 'odeme-emri' ? (expect(title).toBe('ÖDEME EMRİ (ÖRNEK 7)'), { title: 'ODEME EMRI (ORNEK 7)' }) : {}), ...(kind === 'takip-talebi' ? (expect(title).toBe('TAKİP TALEBİ (ÖRNEK 1)'), { title: 'TAKIP TALEBI (ORNEK 1)' }) : {}), ...(kind === 'icra-emri' ? (expect(title).toBe('İCRA EMRİ (ÖRNEK 4-5)'), { title: 'ICRA EMRI (ORNEK 4)' }) : {}), content: kind === 'takip-talebi' ? sentence(once(content, FX_STATEMENT), description) : content };
      },
      word: (kind: string) => (present: string) => {
        const text = previousSignature(present);
        return text.startsWith('<') && text.includes('<w:document') ? wordBody(kind, kind === 'takip-talebi' ? dottedLine(text) : previousNotice(kind, once(text, FX_PARAGRAPHS)), rate).replace('ICRA EMRI (ORNEK 4-5)', 'ICRA EMRI (ORNEK 4)') : text;
      },
      xml: (xml: string) =>
        // K-36: sözleşme faizli kaleme eskiden "YASAL" yazılırdı
        // D08-02: faiz istenen kaleme ve faiz bölümüne eklenen başlangıç günü çıkarılır; geri kalan her bayt eski değerle karşılaştırılır
        once(withoutStartDates(xml), /\n    <FxClaim>[\s\S]*?<TlEquivalent>410000\.00<\/TlEquivalent>\s*<\/FxClaim>/).replace('<InterestType>CONTRACTUAL</InterestType>', '<InterestType>YASAL</InterestType>').replace(
          /<InterestInfo>[\s\S]*?<\/InterestInfo>/,
          () => `<InterestInfo>\n    <Type>YASAL</Type>\n    <Rate>${rate}</Rate>\n    <Description>${description}</Description>\n    <VariableRate>true</VariableRate>\n  </InterestInfo>`,
        ),
      udf: (udf: Record<string, any>) => ({
        ...udf,
        content: {
          ...udf.content,
          sections: udf.content.sections.map((section: any) =>
            section.type === 'DEBTORS' ? { ...section, data: { debtors: section.data.debtors.map(({ type, name, ...rest }: Record<string, any>) => ({ type, name, identityNo: null, taxNo: null, ...rest })) } } : section.type === 'CLAIMS' ? { ...section, data: withoutFxClaim(section.data) } : section.type === 'INTEREST' ? { ...section, data: { interestInfo: { type: 'YASAL', rate, description, variableRate: true } } } : section,
          ),
        },
      }),
    };
  }

  /** Dilekçenin eski yazımı: tutar kuruşsuzdu, icra dosya numarası yerine büro numarası yazılıyordu. */
  const previousPetition = (text: string): string => withoutToday(text).split('10.250,00').join('10.250').split('[İCRA DOSYA NO]').join('2026/TEK-TRY');

  /** 02.01.2027: süre cümlesi İİK m. 284'e göre yenilendi, boş delil satırı ve Word başlığındaki büro numarası kalktı; her biri bir kez aranıp geri çevrilir. */
  const PETITION_WORD_TITLES: Record<string, string> = { 'itirazin-iptali': 'İtirazın İptali Dilekçesi', 'tasarrufun-iptali': 'Tasarrufun İptali Dilekçesi', dolandiricilik: 'Dolandırıcılık Suç Duyurusu' };
  const swapOnce = (text: string, present: string, previous: string): string => {
    if (text.split(present).length !== 2) throw new Error(`Dilekçede bir kez bulunmalı: ${present}`);
    return text.replace(present, () => previous);
  };
  const previousPetitionRows = (kind: string, text: string): string => {
    if (kind === 'tasarrufun-iptali') {
      return swapOnce(text, '5. Tasarruf [TASARRUF TARİHİ] tarihinde yapılmıştır. İİK m. 284 gereğince iptal davası hakkı, tasarrufun yapıldığı tarihten itibaren beş yıl geçmekle düşer.', '5. İİK m. 280 gereğince, tasarrufun yapıldığı tarihten itibaren 5 yıl içinde dava açılmıştır.');
    }
    if (kind !== 'dolandiricilik') return text;
    const witness = text.startsWith('<') ? /<w:p>(?:(?!<\/w:p>).)*>- Tanık beyanları<.*?<\/w:p>/s.exec(text)![0] : '- Tanık beyanları\\n';
    return swapOnce(text, witness, witness + witness.replace('- Tanık beyanları', '- '));
  };
  const previousPetitionWord = (kind: string, part: string): string =>
    part.startsWith('<') && part.includes('<w:document') ? swapOnce(previousPetitionRows(kind, part), `>${PETITION_WORD_TITLES[kind]}<`, `>${PETITION_WORD_TITLES[kind]} - 2026/TEK-TRY<`) : part;

  /** Dosya kaydından üretilen HER belgenin parmak izi (belge çıktısının değişmediğinin ölçüm birimi). */
  async function fingerprintsOf(caseId: string, withPetitions: boolean): Promise<Fingerprints> {
    const fp: Fingerprints = {};
    const previous = await previousInterest(caseId);
    for (const kind of DOCUMENT_KINDS) {
      const text = await get(`/template-engine/${kind}/case/${caseId}`);
      expect(text.status).toBe(200);
      fp[`metin:${kind}`] = sha256(JSON.stringify(previous.text(kind, withoutPathWarning(kind, text.body as { content: string }))));
      if (kind === 'icra-emri') {
        const body = previous.text(kind, withoutPathWarning(kind, text.body as { content: string }));
        const demand = /(\nTOPLAM[^\n]*)\n\n(\S[^\n]*faiz[^\n]*)(\n\n +\*{5}\n)/.exec(body.content)!;
        expect(await contentOf(caseId, 'odeme-emri')).toContain(demand[2]); // ödeme emrindeki cümlenin aynısı
        fp['metin:icra-emri isteksiz'] = sha256(JSON.stringify({ ...body, content: body.content.replace(demand[0], () => demand[1] + demand[3]) }));
      }
      const xml = await getText(`/template-engine/case/${caseId}/xml?type=${kind}`);
      expect(xml.status).toBe(200);
      fp[`xml:${kind}`] = sha256(normalizeXml(previous.xml(String(xml.body))));
      const udf = await get(`/template-engine/case/${caseId}/udf?type=${kind}`);
      expect(udf.status).toBe(200);
      fp[`udf:${kind}`] = sha256(normalizeUdf(previous.udf(withoutPathWarning(kind, udf.body))));
      const word = await getBinary(`/template-engine/case/${caseId}/word?type=${kind}`);
      expect(word.status).toBe(200);
      fp[`word:${kind}`] = sha256(docxEntries(word.body as Buffer, previous.word(kind)));
      const pdf = await getBinary(`/template-engine/case/${caseId}/pdf?type=${kind}`);
      expect(pdf.status).toBe(200);
      fp[`pdf:${kind}`] = sha256(pdfContentStreams(pdf.body as Buffer));
      if (kind === 'takip-talebi') {
        expect(extractPdfText(pdf.body as Buffer).text).toContain(`(${NEW_CLAUSE[withPetitions ? 'TRY' : 'USD']})faiziiletahsilitalebidir.${withPetitions ? '' : 'Alacağın aynen ABD Doları olarak ödenmesi talebidir.'}(Fazlaya`.replace(/\s/g, ''));
      }
    }
    for (const kind of withPetitions ? PETITION_KINDS : []) {
      const text = await get(`/template-engine/${kind}/case/${caseId}`);
      expect(text.status).toBe(200);
      fp[`dilekce:${kind}`] = sha256(previousPetition(previousPetitionRows(kind, JSON.stringify(text.body))));
      const word = await getBinary(`/template-engine/${kind}/case/${caseId}/word`);
      expect(word.status).toBe(200);
      fp[`dilekce-word:${kind}`] = sha256(docxEntries(word.body as Buffer, (part) => previousPetition(previousPetitionWord(kind, previousSignature(part)))));
    }
    return fp;
  }

  const contentOf = async (caseId: string, kind: string) => {
    const res = await get(`/template-engine/${kind}/case/${caseId}`);
    expect(res.status).toBe(200);
    return String(res.body.content);
  };

  /** Belgedeki tutar satırları (kalem satırları + toplam); talep cümlesi "tutarındaki" sözcüğünde kesilir. */
  const amountLines = (content: string): string[] =>
    content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^(\d+\. .*: )?\d{1,3}(\.\d{3})*,\d{2} (TL|\$|EUR)( |$)/.test(line) || line.startsWith('TOPLAM'))
      .map((line) => (line.includes(' tutarındaki ') ? `${line.split(' tutarındaki ')[0]} tutarındaki …` : line));

  /**
   * Dosya kaydından belge üreten HER HTTP yolu — "format seçerek atlanamaz" iddiasının ölçüm birimi.
   * [ad, yöntem, adres]: icra belgeleri 3 türde × (metin, PDF, Word, XML, UDF, UDF indirme, merkezi DOCX / PDF / XML),
   * eski PDF ucu, dava dilekçeleri (JSON, önizleme, Word).
   */
  const officialPaths = (caseId: string): Array<[string, 'GET' | 'POST', string]> => [
    ...DOCUMENT_KINDS.flatMap((kind): Array<[string, 'GET' | 'POST', string]> => [
      [`metin ${kind}`, 'GET', `/template-engine/${kind}/case/${caseId}`],
      [`PDF ${kind}`, 'GET', `/template-engine/case/${caseId}/pdf?type=${kind}`],
      [`Word ${kind}`, 'GET', `/template-engine/case/${caseId}/word?type=${kind}`],
      [`XML ${kind}`, 'GET', `/template-engine/case/${caseId}/xml?type=${kind}`],
      [`UDF ${kind}`, 'GET', `/template-engine/case/${caseId}/udf?type=${kind}`],
      [`UDF indir ${kind}`, 'GET', `/template-engine/case/${caseId}/udf/download?type=${kind}`],
      [`merkezi DOCX ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/docx?type=${kind}`],
      [`merkezi PDF ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/pdf?type=${kind}`],
      [`merkezi XML ${kind}`, 'POST', `/template-engine/cases/${caseId}/documents/xml?type=${kind}`],
    ]),
    ['eski PDF ucu', 'GET', `/pdf/takip-talebi/${caseId}`],
    ...PETITION_KINDS.flatMap((kind): Array<[string, 'GET' | 'POST', string]> => [
      [`dilekçe ${kind}`, 'GET', `/template-engine/${kind}/case/${caseId}`],
      [`dilekçe önizleme ${kind}`, 'GET', `/template-engine/${kind}/case/${caseId}/preview`],
      [`dilekçe Word ${kind}`, 'GET', `/template-engine/${kind}/case/${caseId}/word`],
    ]),
  ];

  const callOfficial = (method: 'GET' | 'POST', path: string, userId: string = adminId) =>
    (method === 'GET' ? get(path, userId) : post(path, {}, userId)).responseType('blob');

  /** Hata yanıtı: JSON gövde (ikili beklenen uçlarda da Buffer olarak gelir). */
  const jsonBody = (res: { body: unknown }): Record<string, any> => {
    const body = res.body as unknown;
    return Buffer.isBuffer(body) ? JSON.parse(body.toString('utf8')) : (body as Record<string, any>);
  };

  const writeCounts = async (caseId: string) => ({
    claimItems: await prisma.claimItem.count({ where: { tenantId, caseId } }),
    dues: await prisma.due.count({ where: { caseId } }),
    artifacts: await prisma.documentArtifact.count({ where: { tenantId } }),
    audits: await prisma.auditLog.count({ where: { tenantId } }),
  });

  /** Reddedilen dosyada HER yol 400 + neden kodu + para birimi dökümü verir; hiçbir kayıt yazılmaz. */
  async function expectEveryPathRejected(
    caseId: string,
    expectedDurum: string,
    expectedCurrencies: string[],
    reasonText: string,
    petitions: 'REJECTED' | 'VALID',
  ) {
    const before = await writeCounts(caseId);
    expect(before.claimItems).toBeGreaterThan(0); // bakıldığının kanıtı: sayaçlar bu dosyanın kayıtlarını görüyor
    const all = officialPaths(caseId);
    expect(all).toHaveLength(3 * 9 + 1 + 3 * 3); // 37 yol
    const paths = all.filter(([name]) => !name.startsWith('dilekçe'));
    const petitionPaths = all.filter(([name]) => name.startsWith('dilekçe'));
    for (const [name, method, path] of petitions === 'REJECTED' ? all : paths) {
      const res = await callOfficial(method, path);
      const body = jsonBody(res);
      expect({ name, status: res.status, code: body.code ?? body.message }).toEqual({ name, status: 400, code: REJECTION_CODE });
      expect(body.message).toContain('Resmî belge üretilemedi');
      expect(body.message).toContain(reasonText);
      expect(body.paraBirimiDurumu.toplamGosterilebilir).toBe(false);
      expect(body.paraBirimiDurumu.paraBirimleri).toEqual(expectedCurrencies);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      // Gövdede çapraz para birimi toplamı yok
      expect(JSON.stringify(body)).not.toMatch(/17\.?000|10\.?550|10\.?250,00/);
      if (!name.startsWith('dilekçe')) expect({ name, durum: body.paraBirimiDurumu.durum }).toEqual({ name, durum: expectedDurum });
    }
    // Dilekçe etiketi sabit "TL": kalemler TRY ise dilekçe geçerlidir, üretilir
    if (petitions === 'VALID') {
      for (const [name, method, path] of petitionPaths) {
        const res = await callOfficial(method, path);
        expect({ name, status: res.status }).toEqual({ name, status: 200 });
      }
    }
    // Reddedilen üretim hiçbir kayıt yazmaz (kalem, üretim kaydı, denetim)
    expect(await writeCounts(caseId)).toEqual(before);
    expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
  }

  describe('tek para birimli geçerli dosya — belge çıktısı AYNEN (reddedilmez)', () => {
    it.each([
      ['TRY', 'TL'],
      ['USD', '$'],
    ])('%s dosya (10.000 anapara + 250 masraf): her belge bu değişiklikten önceki çıktıyla AYNI; yanıt şekli aynı, ek alan / başlık yok', async (currency, symbol) => {
      const caseId = await openCase(`2026/TEK-${currency}`, { currency, dues: [principalOf(currency, 10_000), expense(250)] });

      // Dilekçe sabit "TL" yazar: yalnız TRY dosyada geçerlidir (döviz dosyada reddedilir — aşağıdaki testte)
      const fp = await fingerprintsOf(caseId, currency === 'TRY');
      expect(fp).toEqual(GOLDEN[currency]);

      // Okunur karşılık: tutar satırları kalemin para birimiyle, toplam dosya para birimiyle
      expect(amountLines(await contentOf(caseId, 'takip-talebi'))).toEqual([
        `10.000,00 ${symbol} Asıl alacak (15.01.2026)`,
        `250,00 ${symbol} Masraf (15.01.2026)`,
        `10.250,00 ${symbol}`,
        `10.250,00 ${symbol} tutarındaki …`,
        `10.000,00 ${symbol} Asıl alacak (Tarih:15.01.2026)`,
        `250,00 ${symbol} Masraf (Tarih:15.01.2026)`,
      ]);
      expect(amountLines(await contentOf(caseId, 'odeme-emri'))).toEqual([
        `1. Asıl alacak: 10.000,00 ${symbol}`,
        `2. Masraf: 250,00 ${symbol}`,
        `TOPLAM          : 10.250,00 ${symbol}`,
      ]);
      for (const kind of DOCUMENT_KINDS) {
        const res = await get(`/template-engine/${kind}/case/${caseId}`);
        expect(Object.keys(withoutPathWarning(kind, res.body))).toEqual(['title', 'content', 'format', 'templateCode', 'selection']);
      }
      for (const kind of PETITION_KINDS) {
        const res = await get(`/template-engine/${kind}/case/${caseId}`);
        // Dilekçe sabit "TL" yazar: TRY dosyada geçerli; döviz dosyada aşağıdaki testte reddedilir
        if (currency === 'TRY') expect(Object.keys(res.body)).toEqual(['title', 'content']);
      }
    });

    it.each(['TRY', 'USD'])('%s dosya: eski PDF ucu (2 kalem) 200 ve PDF döner', async (currency) => {
      const caseId = await openCase(`2026/ESKIPDF-${currency}`, { currency, dues: [principalOf(currency, 10_000), expense(250)] });

      const res = await getBinary(`/pdf/takip-talebi/${caseId}`);

      expect({ status: res.status, magic: (res.body as Buffer).subarray(0, 5).toString('latin1') }).toEqual({ status: 200, magic: '%PDF-' });
    });

    it('döviz takibinin kayıtlı ödeme talebi (fiili ödeme günü kuru) faiz cümlesinden ayrı cümle olarak metinde ve Word\'de basılır', async () => {
      const caseId = await openCase('2026/ODEME-TALEBI', { currency: 'USD', subCategory: 'DOVIZ', fxClaimForm: 'FIILI_ODEME_KURU', fxRateType: 'EFEKTIF_SATIS', dues: [contractual(10_000)] });
      const expected = `(${NEW_CLAUSE.USD}) faizi ile tahsili talebidir. Fiili ödeme tarihindeki T.C. Merkez Bankası ABD Doları efektif satış kuru üzerinden Türk Lirası karşılığının tahsili talebidir. (Fazlaya`;

      expect(await contentOf(caseId, 'takip-talebi')).toContain(expected);
      const word = await getBinary(`/template-engine/case/${caseId}/word?type=takip-talebi`);
      expect(docxEntries(word.body as Buffer)).toContain(expected);
    });

    it('iptal edilmiş başka para birimindeki kalem belgeye girmez: iptalden önce reddedilir, iptalden sonra üretilir', async () => {
      const caseId = await openCase('2026/IPTAL', { currency: 'USD', dues: [contractual(10_000)] });
      await addDue(caseId, expense(300), 'EUR');
      const before = await get(`/template-engine/odeme-emri/case/${caseId}`);
      expect({ status: before.status, code: before.body.code }).toEqual({ status: 400, code: REJECTION_CODE }); // kontrol: iptalden önce karma

      const cancelled = await prisma.claimItem.updateMany({ where: { tenantId, caseId, currency: 'EUR' }, data: { status: 'CANCELLED' } });
      expect(cancelled.count).toBe(1);

      expect(amountLines(await contentOf(caseId, 'odeme-emri'))).toEqual(['1. Asıl alacak: 10.000,00 $', 'TOPLAM          : 10.000,00 $']);
    });

    it('alacak girilmemiş dosyada 0,00 tutarlı belge çıkmaz (69-A)', async () => {
      const caseId = await openCase('2026/KALEMSIZ', { currency: 'USD' });

      const res = await get(`/template-engine/odeme-emri/case/${caseId}`);

      expect({ status: res.status, code: res.body.code }).toEqual({ status: 400, code: 'ALACAK_KALEMI_YOK' });
    });
  });

  describe('karma dosya — resmî çıktı HER yolda reddedilir (owner kararı B)', () => {
    it('USD dosya + USD 10.000 + EUR 5.000 + TRY 2.000: 37 yolun HEPSİ 400 + neden + para birimi dökümü; kayıt yazılmaz', async () => {
      const caseId = await openCase('2026/KARMA-USD', { currency: 'USD', dues: [contractual(10_000)] });
      await addDue(caseId, principal(5_000), 'EUR');
      await addDue(caseId, principal(2_000), 'TRY');

      await expectEveryPathRejected(caseId, 'KARMA_PARA_BIRIMI', ['EUR', 'TRY', 'USD'], 'birden fazla para biriminde alacak kalemi var (EUR, TRY, USD)', 'REJECTED');

      // Hata gövdesi: para birimi bazında döküm, çevrilmeden
      const res = await get(`/template-engine/odeme-emri/case/${caseId}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        code: REJECTION_CODE,
        message: expect.stringContaining('Tutarlar çevrilmedi ve belge üretilmedi; hiçbir biçimde (PDF, Word, XML, UDF, metin) üretilmez.'),
        paraBirimiDurumu: expect.objectContaining({
          durum: 'KARMA_PARA_BIRIMI',
          gerekce: 'FARKLI_PARA_BIRIMLERI_TEK_TOPLAMDA_BIRLESTIRILEMEZ',
          toplamEtiketi: { paraBirimi: 'USD', kaynak: 'DOSYA_PARA_BIRIMI' },
          alacakParaBirimi: null,
          toplamlarParaBirimiBazinda: [
            { paraBirimi: 'EUR', kalemSayisi: 1, totals: { principal: 5_000, interest: 0, fees: 0, total: 5_000, currency: 'EUR' } },
            { paraBirimi: 'TRY', kalemSayisi: 1, totals: { principal: 2_000, interest: 0, fees: 0, total: 2_000, currency: 'TRY' } },
            { paraBirimi: 'USD', kalemSayisi: 1, totals: { principal: 10_000, interest: 0, fees: 0, total: 10_000, currency: 'USD' } },
          ],
        }),
      });
      expect(res.body.message).toContain('geçici bir korumadır');
    });

    it('TRY dosya + TRY 2.000 + USD 10.000 + EUR 5.000 ve ekleme sırası ters: aynı sonuç (kalem sırası ya da dosya para birimi kapıyı açmaz)', async () => {
      const tryCase = await openCase('2026/KARMA-TRY', { dues: [principal(2_000)] });
      await addDue(tryCase, principal(10_000), 'USD');
      await addDue(tryCase, principal(5_000), 'EUR');
      const reversed = await openCase('2026/KARMA-SIRA', { currency: 'USD', dues: [contractual(10_000)] });
      await addDue(reversed, principal(2_000), 'TRY');
      await addDue(reversed, principal(5_000), 'EUR');

      for (const caseId of [tryCase, reversed]) {
        const res = await get(`/template-engine/takip-talebi/case/${caseId}`);
        expect(res.status).toBe(400);
        expect(res.body.paraBirimiDurumu).toMatchObject({ durum: 'KARMA_PARA_BIRIMI', paraBirimleri: ['EUR', 'TRY', 'USD'] });
      }
    });

    it('aynı kategoride farklı para birimi (USD 250 + EUR 300 masraf): reddedilir (fer\'iler 550 diye basılmaz)', async () => {
      const caseId = await openCase('2026/KARMA-MASRAF', { currency: 'USD', dues: [contractual(10_000), expense(250)] });
      await addDue(caseId, expense(300), 'EUR');

      const res = await getText(`/template-engine/case/${caseId}/xml?type=takip-talebi`);

      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toMatch(/550|10550/);
      expect(JSON.parse(String(res.body)).paraBirimiDurumu).toMatchObject({ paraBirimleri: ['EUR', 'USD'] });
    });
  });

  it('dosya dövizli, kalem kaydı TRY (eski kayıt): icra belgeleri HER yolda ETIKET_UYUSMUYOR ile reddedilir (dilekçe etiketi TL = kalemler TRY → üretilir); kayıt DEĞİŞTİRİLMEZ', async () => {
    const caseId = await openCase('2026/ESKI', { currency: 'USD', dues: [contractual(10_000), expense(250)] });
    // Eski dosyadaki durumun kurulumu: kalem para birimi TRY damgalı (dosya açılışı düzeltmesinden önceki kayıt)
    await prisma.claimItem.updateMany({ where: { tenantId, caseId }, data: { currency: 'TRY' } });
    const stored = () =>
      prisma.claimItem.findMany({ where: { tenantId, caseId }, select: { id: true, amount: true, currency: true, status: true, updatedAt: true }, orderBy: { id: 'asc' } });
    const before = await stored();
    expect(before).toHaveLength(2);

    await expectEveryPathRejected(caseId, 'ETIKET_UYUSMUYOR', ['TRY'], 'Alacak kalemleri TRY para biriminde kayıtlı', 'VALID');

    const res = await get(`/template-engine/odeme-emri/case/${caseId}`);
    expect(res.body.message).toContain('dosya para birimiyle (USD) etiketlenecek');
    // Reddetme salt okumadır: geçmiş kayıt düzeltilmedi
    expect(await stored()).toEqual(before);
  });

  describe('dava dilekçeleri — tutar sabit "TL" ile yazılır', () => {
    it('TRY dosya: üretilir (tutar kuruşuyla: "10.250,00 TL")', async () => {
      const caseId = await openCase('2026/DILEKCE-TRY', { dues: [principal(10_000), expense(250)] });

      const doc = await get(`/template-engine/itirazin-iptali/case/${caseId}`);

      expect(doc.status).toBe(200);
      expect(doc.body.content).toContain('DAVA DEĞERİ     : 10.250,00 TL');
    });

    it('USD dosya (tek para birimli bile): dilekçe "10.250 TL" yazacağı için reddedilir; AYNI dosyanın icra belgeleri üretilir', async () => {
      const caseId = await openCase('2026/DILEKCE-USD', { currency: 'USD', dues: [contractual(10_000), expense(250)] });

      for (const kind of PETITION_KINDS) {
        for (const suffixPath of ['', '/preview', '/word']) {
          const res = await callOfficial('GET', `/template-engine/${kind}/case/${caseId}${suffixPath}`);
          const body = jsonBody(res);
          expect({ kind, suffixPath, status: res.status, code: body.code }).toEqual({ kind, suffixPath, status: 400, code: REJECTION_CODE });
          expect(body.paraBirimiDurumu).toMatchObject({ durum: 'ETIKET_UYUSMUYOR', toplamEtiketi: { paraBirimi: 'TRY', kaynak: 'SABIT_TL' }, alacakParaBirimi: 'USD' });
          expect(body.message).toContain('dilekçe ise tutarı sabit "TL" ile yazıyor');
        }
      }
      expect((await get(`/template-engine/odeme-emri/case/${caseId}`)).status).toBe(200);
      expect((await getText(`/template-engine/case/${caseId}/xml?type=takip-talebi`)).status).toBe(200);
    });
  });

  describe('merkezi üretim ucu (POST /template-engine/cases/:caseId/documents/:format)', () => {
    const postDocument = (caseId: string, format: string, userId: string = adminId) =>
      http().post(`/template-engine/cases/${caseId}/documents/${format}?type=takip-talebi`).set('x-test-user-id', userId).send({}).responseType('blob');

    const generatedAudits = (caseId: string) =>
      prisma.auditLog.findMany({ where: { tenantId, action: 'DOCUMENT_GENERATED', metadata: { path: ['caseId'], equals: caseId } }, orderBy: { createdAt: 'asc' } });

    it.each(['TRY', 'USD'])(
      '%s dosya: üretilen belge, üretim kaydı anahtarı ve denetim kaydı bu değişiklikten önceki ile AYNI; ek başlık / alan yok',
      async (currency) => {
        const caseId = await openCase(`2026/MERKEZI-${currency}`, { currency, dues: [principalOf(currency, 10_000), expense(250)] });

        const xml = await postDocument(caseId, 'xml');
        const docx = await postDocument(caseId, 'docx');
        const pdf = await postDocument(caseId, 'pdf');
        expect([xml.status, docx.status, pdf.status]).toEqual([201, 201, 201]);

        // Üretilen belge + üretim kaydının anahtarı (veri parmak izi): bu değişiklikten önceki ile aynı
        const artifacts = await prisma.documentArtifact.findMany({ where: { tenantId, caseId }, orderBy: { format: 'asc' } });
        expect(artifacts.map((a) => [a.format, a.status])).toEqual([['DOCX', 'READY'], ['PDF', 'READY'], ['XML', 'READY']]);
        const previous = await previousInterest(caseId);
        const produced = {
          xml: sha256(normalizeXml(previous.xml((xml.body as Buffer).toString('utf8')))),
          docx: sha256(docxEntries(docx.body as Buffer, previous.word('takip-talebi'))),
          pdf: sha256(pdfContentStreams(pdf.body as Buffer)),
          dataHash: [...new Set(artifacts.map((a) => a.dataHash))].join(','),
        };
        expect(produced).toEqual(GOLDEN[`MERKEZI_${currency}`]);

        for (const res of [xml, docx, pdf]) {
          expect(res.headers['x-takip-yolu-secimi']).toBe('ILAMSIZ;basis=PROCEEDING_TYPE;explicit=true');
          expect(res.headers['x-from-cache']).toBe('false');
          expect(Object.keys(res.headers).filter((name) => name.includes('para-birimi'))).toEqual([]);
        }
        const audits = await generatedAudits(caseId);
        expect(audits).toHaveLength(3);
        for (const audit of audits) {
          expect(audit.metadata).toMatchObject({ caseId, documentType: 'TAKIP_TALEBI', adliyeKabulu: 'DOGRULANMADI' });
          expect(audit.metadata).not.toHaveProperty('paraBirimiDurumu');
        }
      },
    );

    it('karma dosya: üç biçimin HEPSİ 400 (JSON gövde, 500 DEĞİL); üretim kaydı ve denetim kaydı YOK; önbellekten de dönmez', async () => {
      const caseId = await openCase('2026/MERKEZI-KARMA', { currency: 'USD', dues: [contractual(10_000)] });
      await addDue(caseId, principal(5_000), 'EUR');
      await addDue(caseId, principal(2_000), 'TRY');

      for (const format of ['xml', 'docx', 'pdf']) {
        const res = await postDocument(caseId, format);
        const body = jsonBody(res);
        expect({ format, status: res.status, code: body.code }).toEqual({ format, status: 400, code: REJECTION_CODE });
        expect(res.headers['content-disposition']).toBeUndefined();
        expect(res.headers['x-from-cache']).toBeUndefined();
      }
      expect(await prisma.documentArtifact.count({ where: { tenantId, caseId } })).toBe(0);
      expect(await generatedAudits(caseId)).toHaveLength(0);
    });
  });

  it('GET belge uçları büro sınırını korur: başka büro karma dosyanın belgesini de para birimi dökümünü de GÖRMEZ (404, 400 değil)', async () => {
    const caseId = await openCase('2026/SINIR', { currency: 'USD', dues: [contractual(10_000)] });
    await addDue(caseId, principal(5_000), 'EUR');
    expect((await get(`/template-engine/odeme-emri/case/${caseId}`)).status).toBe(400); // kontrol: kendi bürosu nedeni görüyor

    for (const [name, method, path] of officialPaths(caseId)) {
      const foreign = await callOfficial(method, path, otherAdminId);
      expect({ name, status: foreign.status }).toEqual({ name, status: 404 });
      expect(JSON.stringify(jsonBody(foreign))).not.toMatch(/paraBirimi|EUR|USD|BELGE_TOPLAMI/);
    }
  });

  /**
   * FINAL-R01 B15-6a — kayıtlı vergi dairesi (Client.taxOffice / Debtor.taxOffice) resmî çıktıya taşınır; PDF ile Word
   * AYNI kaynağı okur. Kusur (main 3df1448fe): dosya kaydı eşlemesi vergi dairesini hiç taşımıyor, PDF doğrudan ilçeyi,
   * Word "vergi dairesi, boşsa ilçe" basıyordu → kayıt dolu olsa bile iki çıktı da ilçeyi yazıyordu.
   * FINAL-R03 F08 EK-4 (A): ilçe yedeği KALDIRILDI. Vergi dairesi boşsa satırda yalnız vergi numarası yazılır, ilçe
   * yalnız adres satırında kalır; belgenin geri kalanı değişmez. Veri sentetiktir.
   */
  describe('FINAL-R01 B15-6a — kayıtlı vergi dairesi resmî çıktıda (takip talebi PDF = Word)', () => {
    const CLIENT_DISTRICT = 'Alacaklıilçe';
    const DEBTOR_DISTRICT = 'Borçluilçe';
    const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
    const compact = (text: string) => text.replace(/\s+/gu, '');
    /** DOCX gövdesindeki görünür metin: yalnız `w:t` metin düğümleri. */
    const docxText = (docx: Buffer): string => {
      const entry = new AdmZip(docx).getEntry('word/document.xml');
      if (!entry) throw new Error('DOCX gövdesi bulunamadı');
      return Array.from(entry.getData().toString('utf8').matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g), (match) => match[1]).join('');
    };

    /**
     * Tüzel kişi alacaklı + borçlu (vergi numaralı); vergi dairesi kayıtta dolu ya da boş.
     * Vergi numarası büro içinde tekildir (veritabanı kısıtı) ve belgeye girer: her dosya kendi SABİT sentetik numarasını alır.
     */
    const openCompanyCase = async (fileNumber: string, VKN: string, taxOffice: { client: string | null; debtor: string | null }) => {
      const client = await prisma.client.create({
        data: {
          tenantId, type: 'COMPANY', displayName: 'Sentetik Ticaret A.Ş.', companyName: 'Sentetik Ticaret A.Ş.', vkn: VKN,
          taxOffice: taxOffice.client, address: 'Deneme Sok. No:1', district: CLIENT_DISTRICT, city: 'Alacaklıil',
        } as never,
      });
      const debtor = await prisma.debtor.create({
        data: { tenantId, type: 'COMPANY', name: 'Sentetik Borçlu Ltd.', companyName: 'Sentetik Borçlu Ltd.', vkn: VKN, taxOffice: taxOffice.debtor } as never,
      });
      await prisma.debtorAddress.create({
        data: { debtorId: debtor.id, street: 'Borçlu Sok. No:3', district: DEBTOR_DISTRICT, city: 'Borçluil', isPrimary: true } as never,
      });
      const caseId = await openCase(fileNumber, {
        creditors: [{ id: client.id, type: 'COMPANY', name: 'Sentetik Ticaret A.Ş.' }],
        caseDebtors: [{ debtorId: debtor.id, role: 'ASIL_BORCLU' }],
        dues: [principal(10_000)],
      });
      // Y-60 (owner 16-A): tam vergi numarası yalnız müvekkilin dosyasında görevli kişinin belgesine yazılır.
      const lawyer =
        (await prisma.lawyer.findFirst({ where: { tenantId, userId: adminId } })) ??
        (await prisma.lawyer.create({ data: { tenantId, userId: adminId, name: 'Görevli', surname: 'Avukat', isActive: true } as never }));
      await prisma.caseLawyer.create({ data: { caseId, lawyerId: lawyer.id } });
      return caseId;
    };

    const takipTalebi = async (caseId: string) => {
      const word = await getBinary(`/template-engine/case/${caseId}/word?type=takip-talebi`);
      const pdf = await getBinary(`/template-engine/case/${caseId}/pdf?type=takip-talebi`);
      expect([word.status, pdf.status]).toEqual([200, 200]);
      return {
        wordText: docxText(word.body as Buffer),
        pdfText: extractPdfText(pdf.body as Buffer).text, // boşluksuz
      };
    };

    it('vergi dairesi DOLU tüzel alacaklı ve borçlu: PDF ve Word kayıtlı adı basar (aynı satır); ilçe yalnız adres satırında', async () => {
      const VKN = '1234567890';
      const caseId = await openCompanyCase('2026/VD-DOLU', VKN, { client: 'Sentetikvergi', debtor: 'Borçluvergi' });
      // Kurulum kanıtı: kayıt gerçekten dolu.
      expect(await prisma.client.count({ where: { tenantId, taxOffice: 'Sentetikvergi' } })).toBe(1);
      expect(await prisma.debtor.count({ where: { tenantId, vkn: VKN, taxOffice: 'Borçluvergi' } })).toBe(1);

      const { wordText, pdfText } = await takipTalebi(caseId);
      const creditorLine = `(Vergi Dairesi: Sentetikvergi Vergi Numarası: ${VKN})`;
      const debtorLine = `(Vergi Dairesi: Borçluvergi Vergi No: ${VKN})`;

      expect(wordText).toContain(creditorLine);
      expect(wordText).toContain(debtorLine);
      expect(pdfText).toContain(compact(creditorLine));
      expect(pdfText).toContain(compact(debtorLine));
      for (const text of [wordText, pdfText]) {
        expect(count(text, CLIENT_DISTRICT)).toBe(1);
        expect(count(text, DEBTOR_DISTRICT)).toBe(1);
      }
    });

    it('vergi dairesi BOŞ tüzel kişi (F08 EK-4): satırda yalnız vergi numarası kalır; dolu çıktıdan yalnız "Vergi Dairesi" ifadesi düşer', async () => {
      const VKN = '1234567891';
      const caseId = await openCompanyCase('2026/VD-BOS', VKN, { client: null, debtor: null });
      const empty = await takipTalebi(caseId);

      for (const text of [empty.wordText, empty.pdfText]) {
        expect(compact(text)).toContain(compact(`Sentetik Ticaret A.Ş. (Vergi Numarası: ${VKN})`));
        expect(compact(text)).toContain(compact(`Sentetik Borçlu Ltd. (Vergi No: ${VKN})`));
        expect(compact(text)).not.toContain('VergiDairesi');
        expect(count(text, CLIENT_DISTRICT)).toBe(1);
        expect(count(text, DEBTOR_DISTRICT)).toBe(1);
      }

      // Aynı dosyada vergi dairesi girilince belgeye yalnız o ifade eklenir; başka hiçbir satır değişmez.
      await prisma.client.updateMany({ where: { tenantId, vkn: VKN }, data: { taxOffice: 'Sentetikvergi' } });
      await prisma.debtor.updateMany({ where: { tenantId, vkn: VKN }, data: { taxOffice: 'Borçluvergi' } });
      const filled = await takipTalebi(caseId);
      const without = (text: string) => compact(text).replace('VergiDairesi:Sentetikvergi', '').replace('VergiDairesi:Borçluvergi', '');
      expect(without(filled.wordText)).toBe(compact(empty.wordText));
      expect(without(filled.pdfText)).toBe(compact(empty.pdfText));
    });

    it('yalnız BORÇLUDA dolu: alacaklı satırında yalnız vergi numarası, borçlu satırında kayıtlı ad (taraflar birbirine sızmaz)', async () => {
      const VKN = '1234567892';
      const caseId = await openCompanyCase('2026/VD-KARMA', VKN, { client: '   ', debtor: 'Borçluvergi' });

      const { wordText, pdfText } = await takipTalebi(caseId);
      const creditorLine = `Sentetik Ticaret A.Ş. (Vergi Numarası: ${VKN})`;
      const debtorLine = `(Vergi Dairesi: Borçluvergi Vergi No: ${VKN})`;

      expect(wordText).toContain(creditorLine);
      expect(wordText).toContain(debtorLine);
      expect(pdfText).toContain(compact(creditorLine));
      expect(pdfText).toContain(compact(debtorLine));
    });
  });
});
