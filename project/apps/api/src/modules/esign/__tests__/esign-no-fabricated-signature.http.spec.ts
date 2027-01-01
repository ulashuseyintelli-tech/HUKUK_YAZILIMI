import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../common/__tests__/refusal-http-app.fixture';
import { ESignController } from '../esign.controller';
import { ESignService } from '../esign.service';

/**
 * E-imza: sağlayıcı ayarlanmamışken uçlar belgeyi "imzalandı", imzayı "geçerli" gösteriyor ve günlüğe SUCCESS yazıyordu.
 * Gerçek denetleyici ve servis kullanılır. Sağlayıcı ayarlıysa da başarı yalnız sağlayıcının verdiği kanıtla (imzalı belge) yazılır.
 */
const DOCUMENT = { documentId: 'belge', documentName: 'dilekce.pdf', documentContent: 'YmVsZ2U=', signerId: 'dosya', signerName: 'Sentetik Vekil', signerTcNo: '10000000146', signatureType: 'QUALIFIED' };
const REAL = { ESIGN_API_URL: 'https://imza.test.invalid', ESIGN_API_KEY: 'sentetik', ESIGN_API_SECRET: 'sentetik' };

describe('E-imza — imza, durum ve doğrulama uydurulmaz', () => {
  let app: INestApplication | undefined;
  let rows: { status: string; provider: string; signedAt?: Date; completedAt?: Date; errorCode?: string }[];
  let errorLog: unknown[];
  const nodeEnv = process.env.NODE_ENV;
  const realFetch = global.fetch;

  const open = async (env: Record<string, string>) => {
    rows = [];
    const esignLog = {
      create: async ({ data }: any) => { rows.push({ ...data }); return { id: String(rows.length - 1) }; },
      update: async ({ where, data }: any) => Object.assign(rows[Number(where.id)], data),
      count: async ({ where = {} }: any = {}) => rows.filter((row) =>
        (!where.status || row.status === where.status) && (!where.provider?.not || row.provider !== where.provider.not)).length,
    };
    const opened = await refusalHttpApp({
      controllers: [ESignController],
      providers: [ESignService, { provide: ConfigService, useValue: { get: (key: string) => env[key] } }, { provide: PrismaService, useValue: { esignLog } }],
    });
    app = opened.app;
    errorLog = opened.errorLog;
    return opened.http;
  };
  const providerAnswers = (body: unknown) => { global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => body }) as never; };

  afterEach(async () => {
    process.env.NODE_ENV = nodeEnv;
    global.fetch = realFetch;
    await app?.close();
    app = undefined;
  });

  const UNCONFIGURED: [string, Record<string, string>, string][] = [
    ['ayar hiç yok', {}, 'production'],
    ['ayar hiç yok (test ortamı)', {}, 'test'],
    ['mock, canlı ortam', { ESIGN_PROVIDER: 'mock' }, 'production'],
    ['mock, geliştirme ortamı', { ESIGN_PROVIDER: 'mock' }, 'development'],
    ['tanınmayan sağlayıcı adı', { ESIGN_PROVIDER: 'eguvenn', ...REAL }, 'production'],
    ['sağlayıcı seçili, bağlantı bilgisi yok', { ESIGN_PROVIDER: 'eguven' }, 'production'],
  ];
  it.each(UNCONFIGURED)('%s: bütün uçlar açık nedenle reddeder; kayıt yazılmaz', async (_name, env, environment) => {
    process.env.NODE_ENV = environment;
    const http = await open(env);
    for (const res of [
      await http().post('/esign/sign').send(DOCUMENT),
      await http().post('/esign/sign/bulk').send({ requests: [DOCUMENT, DOCUMENT] }),
      await http().post('/esign/sign/bulk').send({ requests: [] }),
      await http().get('/esign/status/ISLEM-1'),
      await http().post('/esign/verify').send({ signedDocument: 'YmVsZ2U=' }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ESIGN_UNAVAILABLE');
      expect(res.body.message).toContain('E-imza bağlantısı kurulu değil');
      expect(JSON.stringify(res.body)).not.toMatch(/SIGNED|MOCK|isValid|signedDocument|certificate/);
    }
    expect(rows).toEqual([]);
    expect(errorLog).toEqual([]);
    expect((await http().get('/esign/status')).body).toMatchObject({ provider: 'none', configured: false });
  });

  it('taklit imza yalnız test ortamında ve açıkça istenince çalışır; gerçek imza sayısına girmez', async () => {
    const http = await open({ ESIGN_PROVIDER: 'mock' });
    expect((await http().post('/esign/sign').send(DOCUMENT)).body).toMatchObject({ success: true, provider: 'mock' });
    expect((await http().get('/esign/status')).body).toMatchObject({ provider: 'mock', configured: false, stats: { total: 0, success: 0 } });
  });

  const sign = async (provider: string, answer: unknown) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    providerAnswers(answer);
    return (await http().post('/esign/sign').send(DOCUMENT)).body;
  };

  it.each([
    ['turkcell', { resultCode: '0', transactionId: 'T-1' }],
    ['eguven', { success: true, transactionId: 'T-1' }],
    ['etugra', { basarili: true, islemId: 'T-1' }],
  ])('%s: istek alındı ama imzalı belge yok → imzalandı denmez', async (provider, answer) => {
    expect(await sign(provider, answer)).toMatchObject({ success: true, status: 'PENDING', transactionId: 'T-1' });
    expect(rows).toEqual([expect.objectContaining({ status: 'PENDING', provider })]);
    expect(rows[0].completedAt).toBeUndefined();
    expect(rows[0].signedAt).toBeUndefined();
  });

  it.each([
    ['turkcell', { resultCode: '0' }],
    ['eguven', { success: true }],
    ['etugra', { basarili: true }],
  ])('%s: ne imzalı belge ne işlem numarası var → başarısız', async (provider, answer) => {
    expect(await sign(provider, answer)).toMatchObject({ success: false, status: 'FAILED', errorCode: 'ESIGN_NO_RECEIPT' });
    expect(rows).toEqual([expect.objectContaining({ status: 'FAILED' })]);
  });

  it('etugra: imza zamanı ve imzacı sağlayıcıdan gelmiyorsa uydurulmaz; geliyorsa aynen yazılır', async () => {
    const body = await sign('etugra', { basarili: true, islemId: 'T-1', imzaliPdf: 'UERG' });
    expect(body).toMatchObject({ success: true, status: 'SIGNED', signedDocument: 'UERG' });
    expect(body.signatureInfo).toBeUndefined();
    expect(rows[0]).toMatchObject({ status: 'SUCCESS', signedAt: undefined });
    await app?.close();
    await sign('etugra', { basarili: true, islemId: 'T-2', imzaliPdf: 'UERG', imzaTarihi: '2026-01-05T10:00:00.000Z' });
    expect(rows[0].signedAt).toEqual(new Date('2026-01-05T10:00:00.000Z'));
  });

  it.each(['eguven', 'etugra'])('%s: doğrulama yanıtı geçerli demiyorsa imza geçerli sayılmaz', async (provider) => {
    const http = await open({ ESIGN_PROVIDER: provider, ...REAL });
    for (const answer of [{}, { isValid: 'evet', gecerli: 'evet' }]) {
      providerAnswers(answer);
      expect((await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body).toMatchObject({ isValid: false });
    }
    providerAnswers({ isValid: true, gecerli: true });
    expect((await http().post('/esign/verify').send({ signedDocument: 'UERG' })).body).toMatchObject({ isValid: true });
  });

  it('eguven: tanınmayan durum "imzalandı" gibi aktarılmaz', async () => {
    const http = await open({ ESIGN_PROVIDER: 'eguven', ...REAL });
    for (const [status, expected] of [['SIGNED', 'SIGNED'], ['BILINMEYEN', 'ERROR'], [undefined, 'ERROR']]) {
      providerAnswers({ status });
      expect((await http().get('/esign/status/T-1')).body.status).toBe(expected);
    }
  });
});
