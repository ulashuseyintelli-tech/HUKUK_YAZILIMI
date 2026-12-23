/**
 * F07 R03 PR-3 (§3.6, §3.7, 7.2b) — gönderim / hatırlatma sonucunun SAF sözleşmesi.
 *
 * Ölçülen katman: `ExpenseNotificationService` ve `ExpenseRequestService.sendExpenseEmailWithOutcome` karar mantığı.
 * Veritabanı bellek içi ikamedir, dağıtıcı ikamedir (e-posta ve SMTP yok); gerçek PostgreSQL + HTTP + yerel SMTP ölçümü
 * `expense-send-reminder-f07.http.db-gated.integration.spec.ts` dosyasındadır. Bütün değerler sentetiktir.
 */
import { ConflictException } from '@nestjs/common';
import { ExpenseNotificationService } from '../expense-notification.service';
import { ExpenseRequestService } from '../expense-request.service';
import * as outcome from '../opening-expense-email-outcome';

const TENANT = 'tenant-synthetic';
const USER = 'user-synthetic';
const REQ = 'expense-synthetic';
const dec = (value: number) => ({
  toNumber: () => value,
  toString: () => String(value),
  minus: (other: { toNumber(): number } | number) => dec(value - (typeof other === 'number' ? other : other.toNumber())),
  plus: (other: { toNumber(): number } | number) => dec(value + (typeof other === 'number' ? other : other.toNumber())),
  gt: (other: number) => value > other,
  equals: (other: { toNumber(): number }) => value === other.toNumber(),
});

function world(options: {
  status?: string; currency?: string; total?: number; paid?: number; sendEvidence?: boolean; approvedApproval?: boolean; pendingApproval?: boolean;
  dispatch?: Record<string, unknown>; notificationStatus?: string | null;
} = {}) {
  const request = {
    id: REQ, tenantId: TENANT, clientId: 'client-synthetic', caseId: 'case-synthetic', status: options.status ?? 'PENDING',
    currency: options.currency ?? 'TRY', totalAmount: dec(options.total ?? 1000), paidTotal: dec(options.paid ?? 0), dueDate: null,
    reminderCount: 0, lastReminderAt: null as Date | null, sentAt: null as Date | null, notificationId: null as string | null,
    requestItems: [{ label: 'Sentetik kalem', itemCode: 'SYNTHETIC', description: null, finalAmount: dec(options.total ?? 1000) }],
    client: { id: 'client-synthetic', displayName: 'Sentetik Müvekkil', name: null, email: 'synthetic@example.test', contacts: [] },
    case: { fileNumber: 'SYN-1', executionFileNumber: null, executionOffice: null, debtors: [] },
  };
  const audits: Array<{ action: string; details: any; userId: string }> = [];
  const matches = (filter: any) => !filter || (filter.in ? filter.in.includes(request.status) : !filter.notIn.includes(request.status));
  const updateMany = jest.fn(async ({ where, data }: any) => {
    if (!matches(where.status)) return { count: 0 };
    const { reminderCount, ...plain } = data;
    Object.assign(request, plain);
    if (reminderCount?.increment) request.reminderCount += reminderCount.increment;
    return { count: 1 };
  });
  const auditCreate = jest.fn(async ({ data }: any) => { audits.push(data); return data; });
  const auditFindFirst = jest.fn(async ({ where }: any) => audits.find(a => a.action === where.action
    && (!where.details || a.details?.notificationId === where.details.equals)) ?? null);
  const taskCreate = jest.fn().mockResolvedValue({});
  const tx = { $queryRaw: jest.fn().mockResolvedValue([]), expenseRequest: { updateMany }, expenseAuditLog: { create: auditCreate, findFirst: auditFindFirst }, task: { findMany: jest.fn().mockResolvedValue([]), create: taskCreate, updateMany: jest.fn().mockResolvedValue({ count: 0 }), findFirst: jest.fn().mockResolvedValue(null) } };
  const zero = { _sum: { amount: null } };
  const prisma: any = {
    expenseRequest: { findFirst: jest.fn(async () => request) },
    office: { findFirst: jest.fn().mockResolvedValue({ name: 'Sentetik Büro', phone: null, email: null, bankAccounts: [{ iban: 'TR000000000000000000000000', accountName: 'Sentetik Büro' }] }) },
    expenseAuditLog: { create: auditCreate },
    clientNotification: { findFirst: jest.fn(async ({ where }: any) => {
      if (where.status === 'SENT' && typeof where.dedupeKey === 'object') return options.sendEvidence === false ? null : { id: 'first-send' };
      return options.notificationStatus === undefined || options.notificationStatus === null ? null : { status: options.notificationStatus, errorMessage: null };
    }) },
    officeApprovalRequest: { findFirst: jest.fn(async ({ where }: any) => {
      const status = options.approvedApproval ? 'APPROVED' : options.pendingApproval ? 'PENDING_APPROVAL' : null;
      return status && (!where.status || where.status === status) ? { id: 'approval-synthetic' } : null;
    }) },
    messageTemplate: { findFirst: jest.fn().mockResolvedValue({ id: 'template-synthetic' }) },
    clientOffset: { aggregate: jest.fn().mockResolvedValue(zero) },
    collectionDispositionExpenseApplication: { aggregate: jest.fn().mockResolvedValue(zero) },
    $transaction: jest.fn(async (work: any) => work(tx)),
  };
  const dispatcher = { dispatch: jest.fn().mockResolvedValue({ dedupeKey: `KEY:${REQ}`, ...(options.dispatch ?? { status: 'sent', notificationId: 'n-1' }) }) };
  const service = new ExpenseNotificationService(prisma, {} as never, { get: () => undefined } as never, dispatcher as never);
  return { service, prisma, dispatcher, request, audits, updateMany, taskCreate };
}

describe('F07 R03 PR-3 — gönderim sonucu: yeni gönderim ayrımı', () => {
  it('sağlayıcının bu çağrıda kabul ettiği gönderim `newlySent: true` döner', async () => {
    const w = world({ dispatch: { status: 'sent', notificationId: 'n-1' } });
    expect(await w.service.sendExpenseRequest(TENANT, REQ, USER)).toEqual({ success: true, notificationId: 'n-1', newlySent: true });
  });

  it('önceden gönderilmiş kayda denk gelen çağrı (skipped + SENT satır) `newlySent: false` döner', async () => {
    const w = world({ dispatch: { status: 'skipped', notificationId: 'n-1' }, notificationStatus: 'SENT' });
    expect(await w.service.sendExpenseRequest(TENANT, REQ, USER)).toEqual({ success: true, notificationId: 'n-1', newlySent: false });
  });

  it.each([
    [{ success: true, notificationId: 'n-1', newlySent: true }, 'EMAIL_ACCEPTED'],
    // Alanı taşımayan eski çağıran / ikame: mevcut "kabul edildi" sözleşmesi korunur.
    [{ success: true, notificationId: 'n-1' }, 'EMAIL_ACCEPTED'],
    [{ success: true, notificationId: 'n-1', newlySent: false }, 'EMAIL_ALREADY_SENT'],
  ])('pencere sonucu %j → %s', async (result, status) => {
    const notification = { sendExpenseRequest: jest.fn().mockResolvedValue(result) };
    const service = new ExpenseRequestService({} as never, {} as never, {} as never, notification as never, {} as never, {} as never);
    const response: any = await service.sendExpenseEmailWithOutcome(TENANT, REQ, USER);
    expect(response).toMatchObject({ success: true, notificationId: 'n-1', status, deliveryConfirmed: false });
    if (status === 'EMAIL_ALREADY_SENT') {
      expect(response.resent).toBe(false);
      expect(response.message).toMatch(/^Yeniden gönderilmedi/);
    } else {
      expect(response.message).not.toMatch(/Yeniden gönderilmedi/);
    }
  });

  it('"Yeniden gönderilmedi" sonucu yeni kabul bildirmez', () => {
    expect(outcome.buildExpenseEmailNotResentOutcome()).toEqual({
      status: 'EMAIL_ALREADY_SENT', resent: false, deliveryConfirmed: false, message: expect.stringMatching(/^Yeniden gönderilmedi\./),
    });
  });
});

describe('F07 R03 PR-3 — gönderim kaynak durumu korur', () => {
  it.each([
    ['PENDING', 'SENT', 1],
    ['SENT', 'SENT', 1],
    ['REMINDED', 'SENT', 1],
    ['OVERDUE', 'OVERDUE', 1],
    ['LAWYER_PAID', 'LAWYER_PAID', 1],
  ])('%s kaynağında gönderim sonrası durum %s; gönderim izi her durumda yazılır', async (source, expected, followUpTasks) => {
    const w = world({ status: source });
    await w.service.sendExpenseRequest(TENANT, REQ, USER);
    expect(w.request.status).toBe(expected);
    expect(w.request.sentAt).toBeInstanceOf(Date);
    expect(w.request.notificationId).toBe('n-1');
    expect(w.audits.filter(a => a.action === 'EMAIL_SENT')).toHaveLength(1);
    // Takip görevi, durum korunmadan önceki kuralla aynı taleplerde açılır: ilk kalıcı teslim + ödenmemiş / iptal edilmemiş talep.
    expect(w.taskCreate).toHaveBeenCalledTimes(followUpTasks);
  });

  it.each(['PAID', 'PARTIAL', 'RECEIVED', 'CANCELLED'])('araya giren %s durumu ve alanları değişmez', async (source) => {
    const w = world({ status: source });
    await w.service.sendExpenseRequest(TENANT, REQ, USER);
    expect([w.request.status, w.request.sentAt, w.request.notificationId]).toEqual([source, null, null]);
    expect(w.taskCreate).not.toHaveBeenCalled();
  });
});

describe('F07 R03 PR-3 (7.2b) — çözülemeyen şablon alanı eksik şablondan ayrı kodla yansır', () => {
  it('dağıtıcı `TEMPLATE_FIELD_UNRESOLVED` bildirirse gönderim kaydı ve sonuç bu nedeni taşır; alan adları kayda geçer', async () => {
    const w = world({ dispatch: { status: 'failed', error: 'ham metin', failureCode: 'TEMPLATE_FIELD_UNRESOLVED', unresolvedTokens: ['bilinmeyenAlan'] } });
    const result = await w.service.sendExpenseRequest(TENANT, REQ, USER);
    expect(result).toEqual({ success: false, reason: 'TEMPLATE_FIELD_UNRESOLVED' });
    expect(w.audits).toHaveLength(1);
    expect(w.audits[0]).toMatchObject({
      action: 'EMAIL_FAILED',
      details: { via: 'dispatcher', outcome: 'delivery-not-confirmed', reason: 'TEMPLATE_FIELD_UNRESOLVED', unresolvedTokens: ['bilinmeyenAlan'] },
    });
    expect(JSON.stringify(w.audits[0].details)).not.toContain('ham metin');
    expect(w.request.status).toBe('PENDING');
    expect(outcome.openingExpenseEmailReasonOfAuditDetails(w.audits[0].details)).toBe('TEMPLATE_FIELD_UNRESOLVED');
  });

  it('alanı bildirmeyen dağıtıcı sonucu (kod yok) eski sınıflandırmayla kalır', async () => {
    const w = world({ dispatch: { status: 'failed', error: 'ham metin' } });
    w.prisma.messageTemplate.findFirst.mockResolvedValue(null);
    expect(await w.service.sendExpenseRequest(TENANT, REQ, USER)).toEqual({ success: false, reason: 'TEMPLATE_MISSING' });
  });

  it('kod listeleri ve kullanıcı metni: ayrı neden, yeniden denenebilir, eksik şablon metninden farklı', () => {
    expect(outcome.OPENING_EXPENSE_EMAIL_REASON_CODES).toContain('TEMPLATE_FIELD_UNRESOLVED');
    expect(outcome.EXPENSE_EMAIL_DISPATCH_FAILURE_REASONS).toContain('TEMPLATE_FIELD_UNRESOLVED');
    const unresolved = outcome.describeOpeningExpenseEmailFailure('TEMPLATE_FIELD_UNRESOLVED' as never);
    const missing = outcome.describeOpeningExpenseEmailFailure('TEMPLATE_MISSING');
    expect(unresolved.message).toBeTruthy();
    expect(unresolved.message).not.toBe(missing.message);
    expect(unresolved.requiredInfo.length).toBeGreaterThan(0);
    expect(outcome.buildExpenseEmailNotSentResult(unresolved)).toMatchObject({ success: false, reasonCode: 'TEMPLATE_FIELD_UNRESOLVED', retryable: true });
    expect(outcome.buildExpenseEmailNotSentResult(missing)).toMatchObject({ reasonCode: 'TEMPLATE_MISSING', retryable: true });
  });
});

describe('F07 R03 PR-3 — hatırlatma: ilk gönderim kanıtı, kalan, para birimi, sayaç', () => {
  it('gönderim kanıtı yok + onaylanmış gönderim onayı var → 409; dağıtıcı çağrılmaz', async () => {
    const w = world({ sendEvidence: false, approvedApproval: true });
    const error = await w.service.sendReminder(TENANT, REQ, USER).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED' });
    expect(w.dispatcher.dispatch).not.toHaveBeenCalled();
    expect(w.audits).toHaveLength(0);
  });

  it('gönderim kanıtı yok + BEKLEYEN gönderim onayı var → 409; dağıtıcı çağrılmaz (bekleyen onay sonradan onaylanıp hatırlatma gönderemez)', async () => {
    const w = world({ sendEvidence: false, pendingApproval: true });
    const error = await w.service.sendReminder(TENANT, REQ, USER).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED' });
    expect(w.dispatcher.dispatch).not.toHaveBeenCalled();
    expect(w.audits).toHaveLength(0);
  });

  it('gönderim kanıtı yok + onay da yok → 409; dağıtıcı çağrılmaz, iç onay istenmez (F07 EK-8)', async () => {
    const w = world({ sendEvidence: false });
    const error = await w.service.sendReminder(TENANT, REQ, USER).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'EXPENSE_REMINDER_FIRST_SEND_REQUIRED' });
    expect(w.dispatcher.dispatch).not.toHaveBeenCalled();
    expect(w.audits).toHaveLength(0);
    expect(w.request.reminderCount).toBe(0);
  });

  it('kalan sıfır → 409 EXPENSE_REMINDER_NOTHING_DUE; dağıtıcı çağrılmaz', async () => {
    const w = world({ status: 'SENT', total: 1000, paid: 1000 });
    const error = await w.service.sendReminder(TENANT, REQ, USER).catch(e => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse()).toMatchObject({ code: 'EXPENSE_REMINDER_NOTHING_DUE' });
    expect(w.dispatcher.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['TRY', 1000, 0, '1.000,00 TL'],
    ['TRY', 1000, 400, '600,00 TL'],
    ['USD', 1000, 250, '750,00 USD'],
  ])('şablon alanları kanonik kalanı ve talebin para birimini taşır (%s, toplam %d, ödenen %d → %s)', async (currency, total, paid, expected) => {
    const w = world({ status: 'SENT', currency, total, paid });
    await w.service.sendReminder(TENANT, REQ, USER);
    // F07 K10: metin büronun şablonundan üretilir; servis şablona kalanı ve talebin para birimini verir.
    const { templateCode, amountCurrency, tokens } = w.dispatcher.dispatch.mock.calls[0][2];
    expect([templateCode, amountCurrency]).toEqual(['EXPENSE_REMINDER', currency]);
    expect(`${tokens.remainingAmount} ${tokens.currency}`).toBe(expected);
    expect(tokens.totalAmount).toBe(tokens.remainingAmount);
  });

  it.each([
    ['SENT', 'REMINDED'],
    ['REMINDED', 'REMINDED'],
    ['PARTIAL', 'PARTIAL'],
    ['OVERDUE', 'OVERDUE'],
    ['LAWYER_PAID', 'LAWYER_PAID'],
  ])('yeni gönderimde %s → %s; sayaç bir kez artar', async (source, expected) => {
    const w = world({ status: source, paid: source === 'PARTIAL' ? 100 : 0 });
    const result: any = await w.service.sendReminder(TENANT, REQ, USER);
    expect(result).toMatchObject({ success: true, newlySent: true, status: 'EMAIL_ACCEPTED' });
    expect([w.request.status, w.request.reminderCount]).toEqual([expected, 1]);
    expect(w.request.lastReminderAt).toBeInstanceOf(Date);
    expect(w.audits.map(a => a.action)).toEqual(['REMINDER_SENT']);
  });

  it('önceden gönderilmiş ve kaydı yazılmış hatırlatmaya denk gelen çağrı: "Yeniden gönderilmedi", sayaç ve kayıt artmaz', async () => {
    const w = world({ status: 'SENT' });
    await w.service.sendReminder(TENANT, REQ, USER);
    w.dispatcher.dispatch.mockResolvedValue({ status: 'skipped', notificationId: 'n-1', dedupeKey: `KEY:${REQ}` });
    w.prisma.clientNotification.findFirst.mockImplementation(async ({ where }: any) => (typeof where.dedupeKey === 'object' ? { id: 'first-send' } : { status: 'SENT' }));
    const again: any = await w.service.sendReminder(TENANT, REQ, USER);
    expect(again).toMatchObject({ success: true, newlySent: false, status: 'EMAIL_ALREADY_SENT', resent: false });
    expect(again.message).toMatch(/^Yeniden gönderilmedi/);
    expect(w.request.reminderCount).toBe(1);
    expect(w.audits.map(a => a.action)).toEqual(['REMINDER_SENT']);
  });

  it.each([
    ['PENDING', 'DELIVERY_UNCERTAIN', false, /^Hatırlatmanın gönderildiği doğrulanamadı\. /],
    ['FAILED', 'DELIVERY_REJECTED', true, /^Hatırlatma gönderilmedi\. /],
  ])('gönderilemeyen hatırlatma (bildirim satırı %s): neden %s, REMINDER_FAILED kaydı, sayaç artmaz; metin hatırlatmadan söz eder', async (rowStatus, reasonCode, retryable, opening) => {
    const w = world({ status: 'SENT', dispatch: { status: 'failed', error: 'ham metin' }, notificationStatus: rowStatus });
    const result: any = await w.service.sendReminder(TENANT, REQ, USER);
    expect(result).toMatchObject({ success: false, status: 'EMAIL_NOT_SENT', reasonCode, retryable });
    expect(result.message).toMatch(opening);
    expect(result.message).toContain(outcome.describeOpeningExpenseEmailFailure(reasonCode as never).message);
    expect([w.request.status, w.request.reminderCount]).toEqual(['SENT', 0]);
    expect(w.audits.map(a => a.action)).toEqual(['REMINDER_FAILED']);
    expect(w.audits[0].details).toMatchObject({ outcome: 'delivery-not-confirmed', reason: reasonCode });
    expect(JSON.stringify(w.audits[0].details)).not.toContain('ham metin');
  });
});
