// Office modül grafiği üzerinden yüklenebilen yerel dönüştürücü CI'da çalıştırılmaz.
jest.mock('pdf-poppler', () => ({ convert: jest.fn() }));

import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { OfficeWorkPoolKind, StaffType } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { resolveFounder } from '../../../../scripts/g6-backfill-dry-run';
import { PoaExpiryDeliveryService } from '../../../automation/poa-expiry-delivery.service';
import { ClientNotificationService } from '../../../client-notification/client-notification.service';
import { CaseTaskEscalationService } from '../../../escalation/case-task-escalation.service';
import { OperationalEscalationService } from '../../../escalation/operational-escalation.service';
import { OfficeService } from '../../office.service';
import { OfficeWorkPoolReader } from '../office-work-pool-reader.service';
import { OfficeWorkPoolResolverService } from '../office-work-pool-resolver.service';
import { OfficeWorkPoolSnapshot } from '../office-work-pool.evaluator';

/**
 * B02 §15.3 G8. Gerçek çözümleyici, ortak okuyucu ve altı tüketici çalışır.
 * Yalnız veri erişimi ve taşıyıcılar sentetiktir. Canlı Aşama 5 gözlemi değildir.
 */
const TENANT = 'g8-tenant';
const FLAG = 'OFFICE_WORK_POOL_READ_SOURCE';
const originalSource = process.env[FLAG];
const knownFrom = new Date('2020-01-01T00:00:00Z');
const staff: StaffType[] = ['ADLI_KATIP'];
const full = {
  opStaffTypes: staff,
  escalationManagerLawyerIds: ['manager-z', 'manager-a'],
  escalationFounderLawyerIds: ['founder-z', 'founder-a'],
};
const empty: typeof full = { opStaffTypes: [], escalationManagerLawyerIds: [], escalationFounderLawyerIds: [] };
const scenarios = ['dolu', 'boş', 'tümü pasif', 'eksik bağ'] as const;
type Scenario = typeof scenarios[number];
const email = (id: string) => id + '@example.test';

function fixture(scenario: Scenario, unknown?: OfficeWorkPoolKind, effective?: typeof full) {
  const members = scenario === 'boş' ? empty : full;
  const office = {
    tenantId: TENANT, lawyers: [], ...members, escalationTeamLeadLawyerIds: ['team-lead'],
    opReminderDays: 3, opFounderDays: 6, opEmailEnabled: true, opSmsEnabled: false,
  };
  const pools = effective ?? members;
  const readPoolSnapshot = jest.fn(async (tenantId: string, poolKind: OfficeWorkPoolKind): Promise<OfficeWorkPoolSnapshot> => {
    expect(tenantId).toBe(TENANT);
    const ids = poolKind === 'OP_STAFF_TYPE' ? pools.opStaffTypes :
      poolKind === 'ESCALATION_MANAGER' ? pools.escalationManagerLawyerIds : pools.escalationFounderLawyerIds;
    return {
      anchor: poolKind === unknown ? null : { knownFrom },
      memberships: ids.map(id => ({
        id: 'member-' + id, poolKind, tenantId, validFrom: knownFrom, validUntil: null, revokedAt: null,
        memberLawyerId: poolKind === 'OP_STAFF_TYPE' ? null : id,
        memberStaffType: poolKind === 'OP_STAFF_TYPE' ? id as StaffType : null,
      })),
    };
  });
  const reader = new OfficeWorkPoolReader(new OfficeWorkPoolResolverService({ readPoolSnapshot }));
  const active = scenario !== 'tümü pasif';
  const linked = scenario !== 'eksik bağ';
  const lawyer = (id: string, isActive = true, lawyerRank = 'LAWYER', role = 'LAWYER') => ({
    id, tenantId: TENANT, name: id, surname: 'G8', isActive, lawyerRank, role,
    email: email(id), mobilePhone: 'phone-' + id, userId: 'user-' + id, user: { isActive },
  });
  const lawyers = [
    lawyer('rank-manager', true, 'MANAGER'), lawyer('role-founder', true, 'LAWYER', 'OWNER'), lawyer('team-lead'),
    ...(linked ? [...full.escalationManagerLawyerIds, ...full.escalationFounderLawyerIds].sort().map(id => lawyer(id, active)) : []),
  ];
  // Rol yedeği ile seçilmiş ama pasif veya kayıp üyeyi ayır. Sorgunun tenant ve aktiflik şartını da ölç.
  const findLawyers = jest.fn(async ({ where }: { where: { id?: { in: string[] }; role?: { in: string[] }; lawyerRank?: string } }) => {
    expect(where).toMatchObject({ tenantId: TENANT, isActive: true });
    return lawyers.filter(row => row.isActive &&
      (where.id ? where.id.in.includes(row.id) :
        where.role ? where.role.in.includes(row.role) : row.lawyerRank === where.lawyerRank));
  });
  const findStaff = jest.fn(async ({ where }: { where: { staffType: { in: StaffType[] } } }) => {
    expect(where).toMatchObject({ tenantId: TENANT, isActive: true });
    return linked && active && where.staffType.in.includes('ADLI_KATIP')
      ? [{ id: 'staff', firstName: 'Test', lastName: 'G8', email: email('staff') }] : [];
  });
  const findAdmins = jest.fn(async ({ where }: { where: unknown }) => {
    expect(where).toMatchObject({ tenantId: TENANT, isActive: true, role: 'ADMIN' });
    return [{ id: 'admin', tenantId: TENANT, isActive: true, email: email('admin') }];
  });
  const noDeliveries = { groupBy: async () => [], findMany: async () => [], findFirst: async () => null };
  const auditLog = { findMany: jest.fn().mockResolvedValue([]) };
  const db = {
    auditLog,
    office: { findUnique: async () => office, findFirst: async () => office },
    lawyer: { findMany: findLawyers }, staffMember: { findMany: findStaff }, user: { findMany: findAdmins },
    clientNotification: noDeliveries, escalationEvent: noDeliveries, poaExpiryNotificationDelivery: noDeliveries,
  } as unknown as PrismaService;
  const notifier = { sendEmail: jest.fn(), sendSms: jest.fn() };
  const reporter = { report: jest.fn() };
  const op = new OperationalEscalationService(db, notifier as never, reporter as never, {} as never, reader);
  const ct = new CaseTaskEscalationService(db, notifier as never, reporter as never, reader);
  const poa = new PoaExpiryDeliveryService(db, notifier as never, reader);
  const settings = new OfficeService(db, {} as never, undefined, reader);
  const overview = new ClientNotificationService(db, settings);
  const task = { id: 'g8-task' };
  const resolve = {
    operational: async () => ({
      staff: await op['resolveRecipients'](TENANT, office, 'STAFF'),
      manager: await op['resolveRecipients'](TENANT, office, 'MANAGER'),
      founder: await op['resolveRecipients'](TENANT, office, 'FOUNDER'),
    }),
    caseTask: async () => ({
      manager: await ct['resolveRecipients'](TENANT, office, task, 'MANAGER'),
      founder: await ct['resolveRecipients'](TENANT, office, task, 'FOUNDER'),
    }),
    poa: () => poa['resolveRecipientsForPoa']({ lawyers: [] }, TENANT),
    notification: async () => {
      const response = await overview.getNotificationOverview(TENANT);
      expect(JSON.stringify(response)).not.toMatch(/assignees|manager-[az]|founder-[az]|team-lead|escalation\w+LawyerIds/);
      return response.engines.escalation;
    },
    office: () => settings.getEscalationSettings(TENANT),
    dryRun: () => resolveFounder(db, TENANT, reader),
  };
  return { auditLog, resolve, readPoolSnapshot, findLawyers, findAdmins, findStaff, notifier, op, ct, office, task };
}

afterEach(() => {
  if (originalSource === undefined) delete process.env[FLAG];
  else process.env[FLAG] = originalSource;
  jest.restoreAllMocks();
});

const surfaces = ['operational', 'caseTask', 'poa', 'notification', 'office', 'dryRun'] as const;

describe.each(surfaces)('G8 — %s', surface => {
  it.each(scenarios)('%s — varsayılan LEGACY, EFFECTIVE_DATED ve geri dönüş eşit', async scenario => {
    delete process.env[FLAG];
    const { resolve, readPoolSnapshot, notifier } = fixture(scenario);
    const legacy = await resolve[surface]();
    expect(readPoolSnapshot).not.toHaveBeenCalled();

    process.env[FLAG] = 'EFFECTIVE_DATED';
    const current = await resolve[surface]();
    expect(current).toEqual(legacy);
    expect(readPoolSnapshot).toHaveBeenCalledWith(TENANT, 'ESCALATION_MANAGER');
    if (surface !== 'poa') expect(readPoolSnapshot).toHaveBeenCalledWith(TENANT, 'ESCALATION_FOUNDER');
    if (['operational', 'office', 'notification'].includes(surface)) {
      expect(readPoolSnapshot).toHaveBeenCalledWith(TENANT, 'OP_STAFF_TYPE');
    }

    readPoolSnapshot.mockClear();
    process.env[FLAG] = 'LEGACY';
    expect(await resolve[surface]()).toEqual(legacy);
    expect(readPoolSnapshot).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(notifier.sendSms).not.toHaveBeenCalled();
  });

  it('UNKNOWN boş kabul edilmez, alıcı yedeği çalışmaz ve LEGACY geri dönüşü mümkündür', async () => {
    const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { resolve, findAdmins, notifier } = fixture('boş', 'ESCALATION_MANAGER');
    process.env[FLAG] = 'EFFECTIVE_DATED';
    await expect(resolve[surface]()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(findAdmins).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(notifier.sendSms).not.toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).toContain('ANCHOR_MISSING');
    process.env[FLAG] = 'LEGACY';
    await expect(resolve[surface]()).resolves.toBeDefined();
  });
});

it.each(['INVALID_SOURCE', 'READ_FAILED'])('%s ham hata veya kimlik sızdırmaz', async reason => {
  const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  const { resolve, readPoolSnapshot, findAdmins } = fixture('boş');
  process.env[FLAG] = reason === 'INVALID_SOURCE' ? 'INVALID' : 'EFFECTIVE_DATED';
  readPoolSnapshot.mockRejectedValue(new Error('sensitive'));
  await expect(resolve.poa()).rejects.toBeInstanceOf(ServiceUnavailableException);
  expect(findAdmins).not.toHaveBeenCalled();
  expect(JSON.stringify(errors.mock.calls)).toContain(reason);
  expect(JSON.stringify(errors.mock.calls)).not.toContain(TENANT);
  expect(JSON.stringify(errors.mock.calls)).not.toContain('sensitive');
});

describe('G8 — alıcı kümesi ve sıra', () => {
  it.each(scenarios)('%s — boş havuzun rütbe/rol yedeği pasif veya eksik üyeye uygulanmaz', async scenario => {
    process.env[FLAG] = 'EFFECTIVE_DATED';
    const { resolve } = fixture(scenario);
    const op = await resolve.operational();
    const ct = await resolve.caseTask();
    const managers = scenario === 'dolu' ? full.escalationManagerLawyerIds : scenario === 'boş' ? ['rank-manager'] : [];
    const founders = scenario === 'dolu' ? full.escalationFounderLawyerIds : scenario === 'boş' ? ['role-founder'] : [];
    expect(op.staff.emails.map(row => row.email)).toEqual(scenario === 'dolu' ? [email('staff')] : []);
    for (const group of [op, ct]) {
      expect(group.manager.emails.map(row => row.email).sort()).toEqual(managers.map(email).sort());
      expect(group.founder.emails.map(row => row.email).sort()).toEqual(founders.map(email).sort());
      expect(group.founder.phones.map(row => row.phone).sort()).toEqual(founders.map(id => 'phone-' + id).sort());
    }
    // G6 ilk aktif üyeyi seçer. POA sırası da aynı kümenin legacy sırasını korur.
    expect(await resolve.dryRun()).toBe(scenario === 'dolu' ? 'founder-z' : 'team-lead');
    expect((await resolve.poa()).map(row => row.email)).toEqual(
      scenario === 'dolu' ? full.escalationManagerLawyerIds.map(email) : [email('admin')],
    );
    expect(await resolve.office()).toMatchObject(scenario === 'boş' ? empty : full);
    expect(await resolve.notification()).toEqual({
      key: 'escalation', status: 'ACTIVE', reminderDays: 3, founderDays: 6,
      channels: ['EMAIL'], last24hSent: 0, last24hFailed: 0,
    });
  });

  it('kaynaklar ayrıştığında yeni küme kullanılır ve tek bayrakla eski kaynağa dönülür', async () => {
    const logs = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { resolve } = fixture('dolu', undefined, empty);
    process.env[FLAG] = 'EFFECTIVE_DATED';
    expect((await resolve.operational()).staff.emails).toEqual([]);
    expect((await resolve.caseTask()).manager.emails.map(row => row.email)).toEqual([email('rank-manager')]);
    expect((await resolve.poa()).map(row => row.source)).toEqual(['ADMIN_FALLBACK']);
    expect(await resolve.dryRun()).toBe('team-lead');
    expect(await resolve.office()).toMatchObject(empty);
    expect(logs).toHaveBeenCalledWith(expect.objectContaining({ event: 'office_work_pool_drift', reason: 'MISMATCH' }));
    process.env[FLAG] = 'LEGACY';
    expect(await resolve.office()).toMatchObject(full);
    expect(await resolve.dryRun()).toBe('founder-z');
  });

  it.each(['ESCALATION_MANAGER', 'ESCALATION_FOUNDER'] as const)('%s UNKNOWN ise iki eskalasyon da taşıyıcıyı çağırmadan FAILED döner', async kind => {
    const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    process.env[FLAG] = 'EFFECTIVE_DATED';
    const { op, ct, office, task, notifier, findLawyers } = fixture('dolu', kind);
    const tier = kind === 'ESCALATION_MANAGER' ? 'MANAGER' : 'FOUNDER';
    for (const result of [
      await op['dispatch'](TENANT, office, task, tier, new Date(), null),
      await ct['dispatch'](TENANT, office, task, tier, new Date(), null),
    ]) {
      expect(result).toMatchObject({ result: 'FAILED', emailRecipients: 0, smsRecipients: 0 });
    }
    expect(findLawyers).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(notifier.sendSms).not.toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/@|manager-[az]|founder-[az]/);
  });

  it.each(['LEGACY', 'EFFECTIVE_DATED'])('%s — dondurma okunamazsa alıcı yedeği veya ileti yok', async source => {
    process.env[FLAG] = source;
    const errors = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
    const { auditLog, op, ct, office, task, resolve, findAdmins, notifier } = fixture('dolu');
    auditLog.findMany.mockRejectedValue(new Error('private@example.test'));
    for (const result of [
      await op['dispatch'](TENANT, office, task, 'MANAGER', new Date(), null),
      await ct['dispatch'](TENANT, office, task, 'FOUNDER', new Date(), null),
    ]) {
      expect(result).toMatchObject({ result: 'FAILED', emailRecipients: 0, smsRecipients: 0 });
    }
    await expect(resolve.poa()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(resolve.dryRun()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(findAdmins).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect(notifier.sendSms).not.toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).toContain('office_recipient_check_failed');
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/@|manager-[az]|founder-[az]/);
  });

  it.each(['LEGACY', 'EFFECTIVE_DATED'])('%s — ilk teslim sırasında erişimi dondurulan ikinci adrese göndermez', async source => {
    process.env[FLAG] = source;
    for (const kind of ['op', 'ct'] as const) {
      const { op, ct, task, office, notifier, auditLog } = fixture('dolu');
      notifier.sendEmail.mockImplementationOnce(async () => {
        auditLog.findMany.mockResolvedValue([{ entityId: 'manager-z', action: 'OFFICE_ACCESS_FROZEN' }]);
        return 'SENT';
      });
      const result = kind === 'op'
        ? await op['dispatch'](TENANT, office, task, 'MANAGER', new Date(), null)
        : await ct['dispatch'](TENANT, office, task, 'MANAGER', new Date(), null);
      expect(notifier.sendEmail.mock.calls.map(call => call[1])).toEqual([email('manager-a')]);
      expect(result).toMatchObject({ result: 'SENT', emailRecipients: 1 });
    }
  });

  it('STAFF UNKNOWN, yönetici grubunun okunmasını engellemez', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    process.env[FLAG] = 'EFFECTIVE_DATED';
    const { op, office, task, findStaff, notifier } = fixture('dolu', 'OP_STAFF_TYPE');
    expect(await op['dispatch'](TENANT, office, task, 'STAFF', new Date(), null)).toMatchObject({ result: 'FAILED' });
    expect(findStaff).not.toHaveBeenCalled();
    expect(notifier.sendEmail).not.toHaveBeenCalled();
    expect((await op['resolveRecipients'](TENANT, office, 'MANAGER')).emails).toHaveLength(2);
  });
});
