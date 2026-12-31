import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { isAdvanceActor } from '../case-balance/balance-ledger-owner';
import { financeManagerId, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';
import { TariffData, TariffService } from './tariff.service';
import { turkeyToday } from '../../common/turkey-calendar';

export interface TariffChangeActor {
  readonly id: string;
  readonly tenantId: string;
}
type TariffAction = 'TARIFF_CREATE' | 'TARIFF_UPDATE' | 'TARIFF_IMPORT' | 'TARIFF_RETIRE';

const refuse = {
  authority: () => new ForbiddenException({ code: 'TARIFF_WRITE_FORBIDDEN', message: 'Tarifeyi yalnız büronun mali yetki sahibi değiştirebilir; ayrıca yönetici hesabı ve büroda ortak ya da yönetici konumu gerekir. Kayıt yapılmadı.' }),
  basis: () => new BadRequestException({ code: 'TARIFF_BASIS_REQUIRED', message: 'Değişikliğin dayanağını yazın (örneğin Resmî Gazete tarihi ve sayısı). Kayıt yapılmadı.' }),
  year: () => new BadRequestException({ code: 'TARIFF_YEAR_INVALID', message: 'Geçerli bir tarife yılı yazın.' }),
  data: () => new BadRequestException({ code: 'TARIFF_DATA_INVALID', message: 'Tarife verisi eksik ya da geçersiz. Kayıt yapılmadı.' }),
  exists: () => new ConflictException({ code: 'TARIFF_EXISTS', message: 'Bu yılın tarifesi zaten var. Değiştirmek için güncelleyin; kayıt yapılmadı.' }),
  missing: () => new ConflictException({ code: 'TARIFF_MISSING', message: 'Bu yılın tarifesi yok. İşlem yapılmadı.' }),
  inUse: () => new ConflictException({ code: 'TARIFF_IN_USE', message: 'Geçmiş ya da içinde bulunulan yılın tarifesi geri çekilemez; hesaplar bu tarifeye dayanır.' }),
  changed: () => new ConflictException({ code: 'TARIFF_CHANGED', message: 'Tarife bu sırada başka bir işlemle değişti ya da yazılamadı. Güncel hâlini açıp yeniden deneyin; kayıt yapılmadı.' }),
};

/**
 * R06b S27 — tarife yazımının tek yolu. Talimat tercihi (26.12.2026), kesin onay ayrıca alınacak.
 * Yetki (KARAR 36): büronun mali yetki sahibi, ADMIN hesap rolü VE büroda etkin ortak / yönetici konumu; üçü de veritabanından okunur, sahiplik
 * yazım işleminde yetki kilidi altında yeniden denetlenir. Sahip kurulmamışsa kimse yazamaz. Dayanak zorunludur. Kim, ne zaman, hangi
 * sürümden hangisine ve hangi dayanakla değiştirdiği denetim kaydına yazılır; iz yazılamazsa tarife değişmez, tarife yazılamazsa iz kalmaz.
 * Önceki metni TariffService yazımdan önce saklar. Kaydedilmiş hesaplar yenilenmez.
 *
 * Callers: TariffController (oluştur, güncelle, içe aktar, sil).
 */
@Injectable()
export class TariffChangeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly tariffs: TariffService,
  ) {}

  /** Yeni yıl; varsa üzerine yazmaz. */
  async create(actor: TariffChangeActor, year: number, basis: unknown): Promise<TariffData> {
    const reason = await this.admit(actor, year, basis);
    if (this.tariffs.versionOnDisk(year) !== null) throw refuse.exists();
    const tariff = this.tariffs.createEmptyTariff(year);
    await this.save(actor, 'TARIFF_CREATE', year, null, tariff, reason);
    return tariff;
  }

  async update(actor: TariffChangeActor, year: number, data: TariffData, basis: unknown): Promise<void> {
    const reason = await this.admit(actor, year, basis);
    this.assertComplete(year, data);
    await this.save(actor, 'TARIFF_UPDATE', year, this.tariffs.versionOnDisk(year), data, reason);
  }

  async import(actor: TariffChangeActor, year: number, json: unknown, basis: unknown): Promise<void> {
    const reason = await this.admit(actor, year, basis);
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw refuse.data();
    const data = this.tariffs.fromJSON(year, json);
    this.assertComplete(year, data);
    await this.save(actor, 'TARIFF_IMPORT', year, this.tariffs.versionOnDisk(year), data, reason);
  }

  /**
   * Eksik tarife yazılmaz: bölümü olmayan tarife okunamaz, tutarı olmayan harç kalemi hesaplanamaz ve masraf talebi reddedilir.
   * Bu yüzden yürürlükteki tarifede bulunan bir kalem de yeni metinden düşürülemez.
   */
  private assertComplete(year: number, data: TariffData): void {
    if (!this.tariffs.isComplete(year, data)) throw refuse.data();
    const current = this.tariffs.getTariffData(year);
    const dropped = (['fixed_fees', 'rate_fees', 'postage', 'seizure_fees', 'sale_fees'] as const).some((section) => Object.keys(current?.[section] ?? {}).some((code) => !(code in (data[section] ?? {}))));
    if (dropped) throw refuse.data();
  }

  /**
   * Geri çekme: metin saklanır, yalnız etkin dosya kalkar. Yalnız gelecek yılın tarifesi geri çekilebilir: geçmiş ya da içinde bulunulan
   * yılın tarifesi kalkarsa o yılın harç ve masrafları hesaplanamaz.
   */
  async retire(actor: TariffChangeActor, year: number, basis: unknown): Promise<void> {
    const reason = await this.admit(actor, year, basis);
    const previous = this.tariffs.versionOnDisk(year);
    if (previous === null) throw refuse.missing();
    if (year <= Number(turkeyToday().slice(0, 4))) throw refuse.inUse();
    await this.apply(actor, 'TARIFF_RETIRE', year, previous, null, reason, () => this.tariffs.deleteTariff(year, previous));
  }

  /** Yetki her şeyden önce: yetkisiz kişi yılın ya da verinin durumunu öğrenmez. */
  private async admit(actor: TariffChangeActor, year: number, basis: unknown): Promise<string> {
    const allowed = !!actor?.id && !!actor.tenantId
      && (await this.prisma.user.count({ where: { id: actor.id, tenantId: actor.tenantId, isActive: true, role: 'ADMIN' } })) > 0
      && (await isAdvanceActor(this.prisma, actor.tenantId, actor.id))
      && (await financeManagerId(this.prisma, actor.tenantId)) === actor.id;
    if (!allowed) throw refuse.authority();
    if (!Number.isInteger(year) || year < 1900 || year > 9999) throw refuse.year();
    const reason = typeof basis === 'string' ? basis.trim() : '';
    if (!reason) throw refuse.basis();
    return reason;
  }

  private save(actor: TariffChangeActor, action: TariffAction, year: number, previous: number | null, data: TariffData, basis: string) {
    return this.apply(actor, action, year, previous, this.tariffs.nextVersion(year), basis, () => this.tariffs.saveTariff(year, data, previous));
  }

  private async apply(
    actor: TariffChangeActor, action: TariffAction, year: number, previous: number | null, next: number | null, basis: string,
    write: () => { success: boolean },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, actor.tenantId, 'USE');
      if ((await financeManagerId(tx, actor.tenantId)) !== actor.id) throw refuse.authority();
      await this.audit.logInTransaction(tx, {
        tenantId: actor.tenantId,
        userId: actor.id,
        action,
        entityType: 'TARIFF',
        entityId: String(year),
        oldValues: { version: previous },
        newValues: { version: next },
        metadata: { basis },
      });
      // Dosya en son yazılır ve sürüm kilit altında yeniden karşılaştırılır; ret denetim kaydını da geri alır.
      if (!write().success) throw refuse.changed();
    });
  }
}
