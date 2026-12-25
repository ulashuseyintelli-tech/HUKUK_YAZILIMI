/** Owner kararı 2-A: motor durumu ayarı ve gerçekten biten son turu gösterir; süreç yeni başladıysa "bilinmiyor" kalır. */
const FLAG = 'CASE_TASK_ESCALATION_ENABLED';
const ONLY = 'HUKUK_INTERACTIVE_ONLY';
const saved = { [FLAG]: process.env[FLAG], [ONLY]: process.env[ONLY] };

/** Her çağrı yeni sunucu süreci gibidir: modül durumu sıfırdan kurulur. */
function boot(env: Record<string, string>, tenants: () => Promise<unknown[]> = async () => []) {
  jest.resetModules();
  delete process.env[FLAG];
  delete process.env[ONLY];
  Object.assign(process.env, env);
  const { caseTaskEscalationStatus } = require('../case-task-escalation-status');
  const { CaseTaskEscalationService } = require('../case-task-escalation.service');
  const findMany = jest.fn(tenants);
  const prisma = { tenant: { findMany }, task: { findMany: jest.fn().mockResolvedValue([]) } };
  const service = new CaseTaskEscalationService(prisma, {}, { report: jest.fn().mockResolvedValue(undefined) }, {});
  jest.spyOn(service.logger, 'error').mockImplementation(() => undefined);
  return { status: caseTaskEscalationStatus, service, findMany };
}

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

it('varsayılan kapalıdır; kapalı motorun turu çalışma saati yazmaz', async () => {
  const { status, service, findMany } = boot({});
  await service.scheduledRun();
  expect(findMany).not.toHaveBeenCalled();
  expect(status()).toEqual({ enabled: false, lastRunAt: null, lastRunFailed: false });
});

it('açıkken ilk turdan önce son çalışma bilinmez; tur bitince saati yazılır; yeniden başlayan süreç yine bilinmez', async () => {
  const { status, service } = boot({ [FLAG]: 'true' });
  expect(status()).toEqual({ enabled: true, lastRunAt: null, lastRunFailed: false });
  const before = Date.now();
  await service.scheduledRun();
  expect(Date.parse(status().lastRunAt)).toBeGreaterThanOrEqual(before);
  expect(status().lastRunFailed).toBe(false);
  expect(boot({ [FLAG]: 'true' }).status().lastRunAt).toBeNull();
});

it('hata veren tur başarılı gibi görünmez', async () => {
  const { status, service } = boot({ [FLAG]: 'true' }, async () => { throw new Error('sentetik'); });
  await service.scheduledRun();
  expect(status()).toMatchObject({ enabled: true, lastRunFailed: true });
  expect(status().lastRunAt).not.toBeNull();
});

it('zamanlayıcının kapalı olduğu kipte (HUKUK_INTERACTIVE_ONLY=1) bayrak açık olsa da kapalıdır ve çalışmaz', async () => {
  const { status, service, findMany } = boot({ [FLAG]: 'true', [ONLY]: '1' });
  await service.scheduledRun();
  expect(findMany).not.toHaveBeenCalled();
  expect(status()).toEqual({ enabled: false, lastRunAt: null, lastRunFailed: false });
});
