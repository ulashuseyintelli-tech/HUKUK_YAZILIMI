import { type ExecutionContext, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { ViewerWriteDenyGuard } from '../auth/guards/viewer-write-deny.guard';
import { documentText, documentTextDigest, type DocumentTextKey } from '../template-engine/document-text-registry';
import { officialText } from '../template-engine/official-notice-texts';
import { extractPdfText, stripWhitespace } from '../template-engine/__tests__/pdf-text-extract';
import { AiDocumentService } from './ai-document.service';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';

/** Hazır haciz müzekkeresi de dosyadan üretilen gibi onaylı metni ister ve basar (S44-A); dosya ham PDF olarak iner. Değerler sentetiktir. */
describe('POST /ai/document/template/HACIZ_MUZEKKERE (HTTP)', () => {
  let app: INestApplication;
  let onaylar: DocumentTextKey[] = [];
  const variables: Record<string, string> = { dosyaNo: '2026/4377', date: '01.12.2026', muhatap: 'Sentetik Banka', alacakli: 'Sentetik Alacaklı A.Ş.', borclu: 'Sentetik Borçlu Ltd.', borcMiktari: '777,43', borcKapsami: 'faiz ve giderler dahil' };

  beforeAll(async () => {
    const documentTextApproval = { findMany: async () => onaylar.map((key) => ({ textKey: key, version: documentText(key).version, digest: documentTextDigest(key), decision: 'ONAY', createdAt: new Date() })) };
    const moduleRef = await Test.createTestingModule({
      controllers: [AiController],
      providers: [
        AiDocumentService, { provide: ConfigService, useValue: { get: () => undefined } }, { provide: AiService, useValue: {} },
        { provide: PrismaService, useValue: { documentTextApproval } },
      ],
    })
      .overrideGuard(JwtAuthGuard).useValue({ canActivate: (context: ExecutionContext) => { context.switchToHttp().getRequest().user = { id: 'u', role: 'ADMIN', tenantId: 't' }; return true; } })
      .overrideGuard(ViewerWriteDenyGuard).useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  const iste = (body: object = variables) => request(app.getHttpServer()).post('/ai/document/template/HACIZ_MUZEKKERE').send({ variables: body }).responseType('blob');

  it.each<[string, DocumentTextKey[]]>([['hiçbir onay yok', []], ['yalnız başka haciz metni onaylı', ['HACIZ_ARAC', 'HACIZ_TASINMAZ', 'MAAS_HACZI']]])('%s: belge durur, hangi metnin beklendiği yazılır', async (_ad, keys) => {
    onaylar = keys;
    const res = await iste();
    expect([res.status, (res.body as Buffer).subarray(0, 1).toString()]).toEqual([400, '{']);
    expect(JSON.parse((res.body as Buffer).toString('utf8'))).toMatchObject({ code: 'RESMI_METIN_ONAY_BEKLIYOR', onayBekleyenMetinler: [{ anahtar: 'HACIZ_BANKA' }] });
  });

  it('metin onaylıysa ham PDF iner ve içinde onaylanan metnin kendisi vardır', async () => {
    onaylar = ['HACIZ_BANKA'];
    const res = await iste();
    const file = res.body as Buffer;
    expect([res.status, res.headers['content-type'], file.subarray(0, 5).toString('latin1'), res.headers['content-length']]).toEqual([201, 'application/pdf', '%PDF-', String(file.length)]);
    const metin = stripWhitespace(extractPdfText(file).text);
    const onayli = officialText('HACIZ_BANKA').replace('{alacaklı}', variables.alacakli).replace('{borçlu}', variables.borclu).replace('{kapsam}', variables.borcKapsami).replace('{tutar}', '777,43 TL');
    for (const satir of onayli.split('\n').filter((line) => !line.startsWith('{kapsam},'))) expect(metin).toContain(stripWhitespace(satir));
    expect(metin).not.toContain(stripWhitespace('rica ederim'));
    // Kapsam serbest yazılamaz
    const taninmayan = await iste({ ...variables, borcKapsami: 'her şey dahil' });
    expect([taninmayan.status, JSON.parse((taninmayan.body as Buffer).toString('utf8')).code]).toEqual([400, 'BORC_KAPSAMI_TANINMIYOR']);
    // Ödenecek borç yoksa ya da tutar okunamıyorsa haciz yazısı çıkmaz; kuruşa yuvarlanınca sıfır olan tutar da borç değildir
    for (const [borcMiktari, code] of [['0,00', 'KALAN_BORC_YOK'], ['-5,00', 'KALAN_BORC_YOK'], ['0', 'KALAN_BORC_YOK'], ['bin lira', 'BORC_TUTARI_OKUNAMADI'], ['1,234.56', 'BORC_TUTARI_OKUNAMADI']]) {
      const duran = await iste({ ...variables, borcMiktari });
      expect([borcMiktari, duran.status, JSON.parse((duran.body as Buffer).toString('utf8')).code]).toEqual([borcMiktari, 400, code]);
    }
    expect((await iste({ ...variables, borcMiktari: '1.234,56' })).status).toBe(201);
    // Başlık Türkçe büyük harfle ve bir kez; tarih bir kez; paranın yatacağı hesap ile mühür yeri asıl müzekkeredeki gibi
    expect({ baslik: metin.split('HACİZMÜZEKKERESİ').length - 1, bozuk: metin.includes('HACIZ'), tarih: metin.split(`Tarih:${variables.date}`).length - 1 }).toEqual({ baslik: 1, bozuk: false, tarih: 1 });
    for (const yer of ['İCRADAİRESİHESAPBİLGİLERİ:', 'Banka:', 'IBAN:', 'İmza-Mühür']) expect(metin).toContain(yer);
  });
});
