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
