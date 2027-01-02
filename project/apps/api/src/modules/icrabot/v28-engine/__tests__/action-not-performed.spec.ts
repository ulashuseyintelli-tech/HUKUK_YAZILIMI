import { ConflictException } from '@nestjs/common';
import { ActionHandlerService } from '../action-handler.service';

/**
 * Bağlantısı olmayan e-posta, SMS ve UYAP eylemleri günlüğe "gönderilmedi" yazıyor ama satır "done", çizelge "Action done" oluyordu.
 * Yapılmayan iş yapılmış sayılmaz: satır hata kuyruğuna düşer, doğrudan çalıştırma 409 döner; gönderilmedi kaydı aynen kalır.
 */
const ACTIONS: [string, string, Record<string, string>][] = [
  ['send_email', 'icrabotEmailLog', { to: 'alici@test.invalid', subject: 'Konu' }],
  ['send_sms', 'icrabotSmsLog', { phone: '05550000000', message: 'Metin' }],
  ['uyap_submit', 'icrabotUyapSubmission', { document_type: 'DILEKCE', document_id: 'belge' }],
];

describe.each(ACTIONS)('%s: gönderilmeyen eylem tamamlanmış sayılmaz', (actionType, model, payload) => {
  const build = () => {
    const rows: { status: string }[] = [];
    const timeline: any[] = [];
    const facts: any[] = [];
    const outbox = { claimForProcessing: jest.fn().mockResolvedValue(true), markDone: jest.fn(), markFailed: jest.fn(), markDeadLetter: jest.fn() };
    const prisma = {
      icrabotOutboxAction: { findUnique: async () => ({ id: 'eylem', caseId: 'dosya', tenantId: 'buro', runId: null, actionType, payload, status: 'pending', attemptCount: 0 }) },
      case: { findUnique: async () => ({ id: 'dosya', tenantId: 'buro' }), findFirst: async () => ({ id: 'dosya' }) },
      [model]: { create: async ({ data }: any) => { rows.push(data); return data; } },
    };
    const service = new ActionHandlerService(
      prisma as never, outbox as never, { addEntry: async (entry: unknown) => { timeline.push(entry); } } as never,
      { write: async (...args: unknown[]) => { facts.push(args); } } as never,
    );
    (service as any).logger = { debug: () => undefined, log: () => undefined, warn: () => undefined, error: () => undefined };
    return { service, outbox, rows, timeline, facts };
  };

  it('kuyruk: hata kuyruğuna nedeniyle düşer, yeniden denenmez, "done" yazılmaz', async () => {
    const { service, outbox, rows, timeline, facts } = build();
    const result = await service.dispatch('eylem', { kind: 'platform' });
    expect(result).toMatchObject({ success: false, deadLettered: true, error: expect.stringMatching(/gönderilmedi/i) });
    expect(outbox.markDone).not.toHaveBeenCalled();
    expect(outbox.markFailed).not.toHaveBeenCalled();
    expect(outbox.markDeadLetter).toHaveBeenCalledWith('eylem', expect.objectContaining({ reasonCode: 'TRANSPORT_NOT_CONFIGURED' }), { incrementAttempt: true });
    expect(rows).toEqual([expect.objectContaining({ status: actionType === 'uyap_submit' ? 'failed' : 'NOT_SENT' })]);
    expect(timeline.map((entry) => entry.title)).toEqual([`Action dead-lettered: ${actionType}`, "Action feedback written"]);
    expect(JSON.stringify(facts)).not.toContain('"done"');
  });

  it('doğrudan çalıştırma: beklenen 409 ve neden', async () => {
    const error = await build().service.executeDirectly(actionType, payload, 'dosya', { kind: 'tenant', tenantId: 'buro' }).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toEqual({ code: 'TRANSPORT_NOT_CONFIGURED', message: expect.stringMatching(/gönderilmedi/i) });
  });
});
