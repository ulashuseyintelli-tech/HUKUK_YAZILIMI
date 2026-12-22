import { availableRecipientIds } from '../../office-lifecycle/access-state';
import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { StaffType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { OfficeLawyerPoolKind, OfficeWorkPoolResolution } from './office-work-pool.contract';
import { compareOfficeWorkPoolParity, maskIdentity } from './office-work-pool-parity';
import { OfficeWorkPoolPrismaRepository } from './office-work-pool.repository';
import { OfficeWorkPoolResolverService } from './office-work-pool-resolver.service';

/** UNKNOWN veya teknik hata boş havuz değildir. Rütbe/rol yedeğine düşülmez. */
export class WorkPoolReadError extends ServiceUnavailableException {
  constructor() {
    super({ code: 'WORK_POOL_UNAVAILABLE', message: 'Alıcı grubu doğrulanamadı' });
  }
}

/** B02 §9.3. Yalnız okuma geçişi, çift yazım ve aktiflik kuralı tüketicilerde korunur. */
@Injectable()
export class OfficeWorkPoolReader {
  private readonly logger = new Logger(OfficeWorkPoolReader.name);

  constructor(private readonly resolver: OfficeWorkPoolResolverService) {}

  /** Nest dışında doğrudan oluşturulan servisler için de aynı okuyucu ve aynı seçim. */
  static fromPrisma(prisma: PrismaService) {
    return new OfficeWorkPoolReader(new OfficeWorkPoolResolverService(new OfficeWorkPoolPrismaRepository(prisma)));
  }

  /** Çağıranlar: operasyonel ve dosya eskalasyonu, POA, OfficeService (bildirim özeti dahil) ve G6. */
  lawyers(tenantId: string, kind: OfficeLawyerPoolKind, legacy: readonly string[] = [], at = new Date()) {
    return this.read(kind, legacy, () => this.resolver.resolveLawyerPool(kind, at, tenantId));
  }

  /** Çağıranlar: operasyonel eskalasyon ve OfficeService.getEscalationSettings. */
  staffTypes(tenantId: string, legacy: readonly StaffType[] = [], at = new Date()) {
    return this.read('OP_STAFF_TYPE', legacy, () => this.resolver.resolveStaffTypePool('OP_STAFF_TYPE', at, tenantId));
  }

  private async read<T extends string>(
    kind: OfficeLawyerPoolKind | 'OP_STAFF_TYPE',
    legacy: readonly T[],
    resolve: () => Promise<OfficeWorkPoolResolution<T>>,
  ): Promise<T[]> {
    const source = process.env.OFFICE_WORK_POOL_READ_SOURCE ?? 'LEGACY';
    if (source === 'LEGACY') return [...legacy];
    if (source !== 'EFFECTIVE_DATED') {
      this.logger.error({ event: 'office_work_pool_read_failed', kind, reason: 'INVALID_SOURCE' });
      throw new WorkPoolReadError();
    }
    let result: OfficeWorkPoolResolution<T>;
    try {
      result = await resolve();
    } catch {
      this.logger.error({ event: 'office_work_pool_read_failed', kind, reason: 'READ_FAILED' });
      throw new WorkPoolReadError();
    }
    if (result.status === 'UNKNOWN') {
      this.logger.error({ event: 'office_work_pool_read_failed', kind, reason: result.reason });
      throw new WorkPoolReadError();
    }
    // G6 ilk etkin avukatı seçer. Aynı kümede eski öncelik sırasını koru, üyeliği yalnız resolver belirler.
    const parity = compareOfficeWorkPoolParity(legacy, result, maskIdentity);
    if (parity.status === 'PASS') return [...new Set(legacy)];
    this.logger.warn({ event: 'office_work_pool_drift', kind, reason: parity.status });
    return [...result.members];
  }
}

/** Çağıranlar: operasyonel ve dosya eskalasyonu, vekâlet süre bildirimi ve G6.
 * Seçim dalı belirlendikten sonra uygula. Dondurma, dolu grubu boş grup yedeğine dönüştürmez. */
export async function filterFrozenRecipients<T extends { id: string }>(
  prisma: PrismaService, tenantId: string, type: 'LAWYER' | 'STAFF', candidates: T[],
): Promise<T[]> {
  if (!candidates.length) return [];
  try {
    const eligible = new Set(await availableRecipientIds(prisma, tenantId, type, candidates));
    return candidates.filter(row => eligible.has(row.id));
  } catch {
    Logger.error({ event: 'office_recipient_check_failed', type }, OfficeWorkPoolReader.name);
    throw new WorkPoolReadError();
  }
}

/** Çağıranlar: eskalasyon, vekâlet ve G6. Hesap bağlantısı olmayan etkin kart da alıcı olabilir. */
export function activeRecipientWhere(tenantId: string) {
  return { tenantId, isActive: true, OR: [{ userId: null }, { user: { tenantId, isActive: true } }] };
}

/** Çağıranlar: iki eskalasyon servisi ve POA. Tur başındaki kişisel seçim dönüşte geçersiz olabilir. */
export async function currentRecipientOffice(prisma: PrismaService, tenantId: string) {
  try {
    return await prisma.office.findUnique({
      where: { tenantId },
      select: {
        escalationManagerLawyerIds: true, escalationFounderLawyerIds: true,
        escalationTeamLeadLawyerIds: true, poaExpiryRecipientLawyerIds: true,
        poaExpiryNotificationEnabled: true, opStaffTypes: true,
      },
    });
  } catch {
    throw new WorkPoolReadError();
  }
}

export interface EscalationRecipients {
  emails: { id: string; name: string; email: string }[];
  phones: { id: string; name: string; phone: string }[];
}

/** Çağıranlar: operasyonel ve dosya eskalasyonu. İlk çözümlemeden sonraki her dış çağrı
 * öncesinde kartı, alıcı grubunu ve hedefi yeniden doğrula. Tura yeni alıcı ekleme. */
export function escalationDeliveryCheck(resolve: () => Promise<EscalationRecipients>) {
  let first = true;
  return async (target: EscalationRecipients['emails' | 'phones'][number]) => {
    if (first) {
      first = false;
      return true;
    }
    const current = await resolve();
    return 'email' in target
      ? current.emails.some(r => r.id === target.id && r.email === target.email && r.name === target.name)
      : current.phones.some(r => r.id === target.id && r.phone === target.phone && r.name === target.name);
  };
}
