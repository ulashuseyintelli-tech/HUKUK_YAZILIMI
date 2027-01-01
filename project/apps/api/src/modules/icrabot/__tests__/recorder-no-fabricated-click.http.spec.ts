import { INestApplication } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { refusalHttpApp } from '../../../common/__tests__/refusal-http-app.fixture';
import { RecorderController, RecorderTestController } from '../recorder/recorder.controller';
import { SelectorHealthService } from '../recorder/selector-health.service';
import { SelectorScoringService } from '../recorder/selector-scoring.service';
import { UiMapRecorderService } from '../recorder/uimap-recorder.service';

/** Tıklama testi tarayıcı açmadan "başarılı" dönüyor, sağlık günlüğüne success=true yazıyor ve kaydı test edilmiş gibi onaylıyordu. */
describe('Kaydedici — yapılmayan tıklama testi başarılı gösterilmez', () => {
  let app: INestApplication;
  let http: Awaited<ReturnType<typeof refusalHttpApp>>['http'];
  let errorLog: unknown[];
  let writes: [string, any][];
  let selectorKind: string;

  beforeAll(async () => {
    const write = (name: string) => async ({ data }: any) => { writes.push([name, data]); return data; };
    const prisma = {
      selectorHealthLog: { create: write('health') },
      icrabotUiMapRecording: { findFirst: async () => ({ id: 'kayit', label: 'Ara', selector: '#ara', alternatives: [], selectorKind }), update: write('recording') },
      icrabotBundle: { findFirst: async () => ({ id: 'paket', content: {} }), update: write('bundle') },
    };
    ({ app, http, errorLog } = await refusalHttpApp({
      controllers: [RecorderController, RecorderTestController],
      providers: [SelectorHealthService, UiMapRecorderService, SelectorScoringService, { provide: PrismaService, useValue: prisma }],
    }));
  });
  beforeEach(() => { writes = []; selectorKind = 'button'; });
  afterAll(async () => { await app?.close(); });

  it('tıklama testi: yapılamadığı söylenir, sağlık günlüğüne başarı yazılmaz', async () => {
    const res = await http().post('/icrabot/recorder-test/click-test').send({ selector: '#ara' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'CLICK_TEST_UNAVAILABLE', message: expect.stringContaining('yapılamadı') });
    expect(writes).toEqual([]);
  });

  it('testle onaylama: test yapılamadığı için onay durur', async () => {
    const res = await http().post('/icrabot/recorder/approve').send({ recordingId: 'kayit' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CLICK_TEST_UNAVAILABLE');
    expect(writes).toEqual([]);
  });

  it.each([{ force: true }, { autoTest: false }])('açık istekle (%j) onaylanır; test sonucu uydurulmaz', async (choice) => {
    const res = await http().post('/icrabot/recorder/approve').send({ recordingId: 'kayit', ...choice });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('"testResult":{');
    expect(writes.map(([name]) => name)).toEqual(['recording', 'bundle']);
  });

  it('tablo sütununda test zaten istenmez; onay değişmeden sürer', async () => {
    selectorKind = 'table_column';
    expect((await http().post('/icrabot/recorder/approve').send({ recordingId: 'kayit' })).status).toBe(201);
  });

  it('beklenen ret hata günlüğüne yazılmaz', () => expect(errorLog).toEqual([]));
});
