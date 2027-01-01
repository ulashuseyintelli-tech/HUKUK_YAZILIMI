import { Injectable, Logger } from '@nestjs/common';
import { isZeroAmount } from './postage-on';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { RuntimeStoragePaths, runtimeStoragePaths } from '../../common/storage/runtime-storage-paths';
import { turkeyToday } from '../../common/turkey-calendar';
import type { ITariffRepository, Tariff as SharedTariff, TariffStageFee } from '@shared/types';

/**
 * Tariff Service
 * 
 * Sorumluluklar:
 * - YAML tarife dosyalarını yönetme (CRUD)
 * - Tarife verisi sağlama (ITariffRepository)
 * - Admin işlemleri
 * 
 * NOT: Masraf hesaplama bu modülün sorumluluğunda DEĞİL.
 * @see fee-engine - Masraf hesaplama için tek kaynak
 * @see ARCHITECTURE.md - Source of Truth Matrix
 */

/**
 * Bir tarife yılının YAML'ında zorunlu bir bölüm eksik olduğunda fırlatılır.
 * Fail-closed: eksik veri asla sessizce {} / 0 olarak ele alınmaz.
 */
export class MissingTariffSectionError extends Error {
  constructor(
    public readonly year: number,
    public readonly section: keyof TariffData,
  ) {
    super(`Tarife ${year} zorunlu "${section}" bölümünü içermiyor — eksik/hatalı yapılandırma nedeniyle tarife çözümü reddedildi.`);
    this.name = 'MissingTariffSectionError';
  }
}

export interface TariffData {
  version: number;
  year: number;
  effective_date: string;
  fixed_fees: Record<string, { amount: number | null; label: string; item_type: string; applies_to: string[] }>;
  rate_fees: Record<string, { rate: number; label: string; item_type: string; base: string; applies_to: string[]; min_amount?: number }>;
  postage: Record<string, { amount: number | null; label: string; description: string; effective_from?: string; earlier?: Array<{ amount: number; effective_from: string }> }>;
  penalties: Record<string, { default_rate: number; max_rate?: number; label: string }>;
  seizure_fees?: Record<string, { amount?: number; label: string; item_type: string }>;
  sale_fees?: Record<string, { amount?: number; label: string; item_type: string }>;
}

/**
 * toSharedFormat() bu bölümlerin her birini Object.entries() ile koşulsuz okur.
 * Biri eksikse fail-closed davranır (MissingTariffSectionError) — sessizce {} / 0 asla üretilmez.
 * (version/year/effective_date bu listede değil: eksiklikleri farklı bir hata modeli üretir —
 * crash değil, sessiz undefined — bu guard'ın kapsamı dışında.)
 */
const REQUIRED_TARIFF_SECTIONS: Array<keyof TariffData> = [
  'fixed_fees',
  'rate_fees',
  'postage',
  'penalties',
];

/** Resmî tarifeden gelen harç ve pul kalemleri: türü yanlış (`EXPENSE`) yazılsa da büro tahmini sayılmaz. */
const OFFICIAL_CHARGE_KEYS: ReadonlySet<string> = new Set(['application_fee', 'poa_copy_fee', 'bar_stamp_fee', 'haciz_harci', 'satis_harci']);

/**
 * Resmî harç / pul 0 mı? Resmî tarifede sıfır tutar yoktur, kuruşa yuvarlanınca 0 kalan tutar "girilmedi" demektir. Büro tahmini
 * (`EXPENSE`) 0 olabilir; hangi kalemin resmî olduğu türünden değil anahtarından anlaşılır.
 *
 * <remarks>Çağrıldığı yerler: TariffService.toSharedFormat() ve isComplete()</remarks>
 */
const isZeroCharge = ([key, fee]: [string, { amount?: number | null; item_type?: string }]): boolean =>
  isZeroAmount(fee.amount) && (fee.item_type !== 'EXPENSE' || OFFICIAL_CHARGE_KEYS.has(key));

export interface TariffSummary {
  year: number;
  effectiveDate: string;
  fixedFeesCount: number;
  rateFeesCount: number;
  postageTypesCount: number;
  isActive: boolean;
}

@Injectable()
export class TariffService implements ITariffRepository {
  private readonly logger = new Logger(TariffService.name);
  private readonly configPath: string;
  private tariffs: Map<number, TariffData> = new Map();

  private readonly storage: RuntimeStoragePaths;

  constructor(storage?: RuntimeStoragePaths) {
    // DI her zaman saglar (StorageModule @Global); dogrudan `new` ile kurulan
    // testlerde ayni cozumleme/dogrulama zinciri kullanilir.
    this.storage = storage ?? runtimeStoragePaths();
    this.configPath = this.storage.bucketDir('TARIFFS');
    this.loadAllTariffs();
    // Tarife dosyasi mali hesaplamanin TEK gercek kaynagidir. Production'da bos
    // bir kok sessizce "tarife yok" demek yerine boot'ta HARD FAIL uretir.
    if (this.storage.isProduction && this.tariffs.size === 0) {
      throw new Error(
        `Tarife bulunamadi: ${this.configPath}. Production'da en az bir tarife dosyasi ZORUNLUDUR.`,
      );
    }
  }

  // ============================================
  // ITariffRepository Implementation
  // ============================================

  /**
   * Shared Tariff formatına dönüştür
   */
  private toSharedFormat(data: TariffData): SharedTariff {
    for (const section of REQUIRED_TARIFF_SECTIONS) {
      if (!data[section]) {
        throw new MissingTariffSectionError(data.year, section);
      }
    }

    const stageFees = (section: TariffData['seizure_fees']): Record<string, TariffStageFee> =>
      Object.fromEntries(Object.entries(section ?? {}).map(([k, v]) => [k, { amount: isZeroCharge([k, v]) ? undefined : v.amount, label: v.label, itemType: v.item_type }]));

    return {
      version: data.version,
      year: data.year,
      effectiveDate: data.effective_date,
      seizureFees: stageFees(data.seizure_fees),
      saleFees: stageFees(data.sale_fees),
      fixedFees: Object.fromEntries(
        // Tutarı girilmemiş ya da 0 girilmiş resmî harç tarifede yok sayılır: hesap "hesaplanamadı" der, sıfır ya da eski yılın tutarını kullanmaz
        Object.entries(data.fixed_fees).filter((entry) => entry[1].amount != null && !isZeroCharge(entry)).map(([k, v]) => [k, {
          amount: v.amount as number,
          label: v.label,
          itemType: v.item_type,
          appliesTo: v.applies_to,
        }])
      ),
      rateFees: Object.fromEntries(
        Object.entries(data.rate_fees).filter(([, v]) => v.rate !== 0).map(([k, v]) => [k, {
          rate: v.rate,
          label: v.label,
          itemType: v.item_type,
          base: v.base,
          appliesTo: v.applies_to,
          minAmount: v.min_amount,
        }])
      ),
      postage: Object.fromEntries(
        Object.entries(data.postage).map(([k, v]) => [k, {
          amount: v.amount,
          label: v.label,
          description: v.description,
          ...(v.effective_from ? { effectiveFrom: v.effective_from } : {}),
          ...(v.earlier ? { earlier: v.earlier.map((period) => ({ amount: period.amount, effectiveFrom: period.effective_from })) } : {}),
        }])
      ),
      penalties: Object.fromEntries(
        Object.entries(data.penalties).map(([k, v]) => [k, {
          defaultRate: v.default_rate,
          maxRate: v.max_rate,
          label: v.label,
        }])
      ),
    };
  }

  /**
   * ITariffRepository: Get tariff by year (returns SharedTariff for interface compliance)
   */
  getTariff(year: number): SharedTariff | null {
    const data = this.getTariffData(year);
    return data ? this.toSharedFormat(data) : null;
  }

  /**
   * Get raw tariff data (internal use)
   */
  getTariffData(year: number): TariffData | null {
    return this.tariffs.get(year) || null;
  }

  /**
   * ITariffRepository: Get tariff in shared format (alias)
   */
  getSharedTariff(year: number): SharedTariff | null {
    return this.getTariff(year);
  }

  /**
   * Türkiye takvimine göre içinde bulunulan yılın tarifesi. Yılın tarifesi girilmemişse null: önceki yılın harcı yürürlükten
   * kalktığı için yerine geçmez (S42).
   */
  getActiveTariff(): SharedTariff | null {
    const data = this.getActiveTariffData();
    return data ? this.toSharedFormat(data) : null;
  }

  /**
   * Get active raw tariff data (internal use)
   */
  getActiveTariffData(): TariffData | null {
    return this.tariffs.get(Number(turkeyToday().slice(0, 4))) ?? null;
  }

  /**
   * ITariffRepository: Get active tariff in shared format (alias)
   */
  getActiveSharedTariff(): SharedTariff | null {
    return this.getActiveTariff();
  }

  getAvailableYears(): number[] {
    return Array.from(this.tariffs.keys()).sort((a, b) => b - a);
  }

  // ============================================
  // Internal Methods
  // ============================================

  // Tum tarifeleri yukle
  private loadAllTariffs(): void {
    try {
      const files = fs.readdirSync(this.configPath).filter(f => f.endsWith('.yaml'));
      for (const file of files) {
        const year = parseInt(file.replace('.yaml', ''));
        if (!isNaN(year)) {
          const content = fs.readFileSync(path.join(this.configPath, file), 'utf8');
          const tariff = yaml.load(content) as TariffData;
          this.tariffs.set(year, tariff);
          this.logger.log(`Tarife yuklendi: ${year}`);
        }
      }
    } catch (error) {
      this.logger.error('Tarife yukleme hatasi:', error);
    }
  }

  // Tum tarifelerin ozetini getir
  getAllTariffs(): TariffSummary[] {
    const currentYear = Number(turkeyToday().slice(0, 4));
    return Array.from(this.tariffs.entries()).map(([year, tariff]) => ({
      year,
      effectiveDate: tariff.effective_date,
      fixedFeesCount: Object.keys(tariff.fixed_fees || {}).length,
      rateFeesCount: Object.keys(tariff.rate_fees || {}).length,
      postageTypesCount: Object.keys(tariff.postage || {}).length,
      isActive: year === currentYear,
    })).sort((a, b) => b.year - a.year);
  }

  /** Diskteki sürüm; tarife yoksa null. Caller: TariffChangeService. */
  versionOnDisk(year: number): number | null {
    const filePath = this.tariffFilePath(year);
    return fs.existsSync(filePath) ? this.readVersionFromDisk(filePath) : null;
  }

  /** Bir sonraki sürüm: geri çekilmiş yıl yeniden açılsa da saklanan bir sürümün numarası yeniden kullanılmaz. */
  nextVersion(year: number): number {
    const kept = fs.readdirSync(this.configPath).flatMap((name) => {
      const match = new RegExp(`^${year}\\.v(\\d+)(-\\d+)?\\.onceki$`).exec(name);
      return match ? [Number(match[1])] : [];
    });
    return Math.max(this.readVersionFromDisk(this.tariffFilePath(year)), ...kept) + 1;
  }

  /**
   * Yeni tarife olustur/guncelle. Üzerine yazmadan önce diskteki metin olduğu gibi `<yıl>.v<sürüm>.onceki` adıyla saklanır (R06b S27).
   * `expected`: çağıranın gördüğü sürüm (null = tarife yoktu); verilmişse kilit altında karşılaştırılır, uymazsa yazılmaz.
   * HTTP yolu yalnız TariffChangeService'tir (yetki, dayanak, denetim izi orada).
   */
  saveTariff(year: number, data: TariffData, expected?: number | null): { success: boolean; message: string } {
    try {
      // Veriyi dogrula
      if (!data.fixed_fees || !data.postage) {
        return { success: false, message: 'Gecersiz tarife verisi' };
      }

      const filePath = this.tariffFilePath(year);

      // Kayip guncelleme onlemi: version artirimi ve yazim, dosya bazli
      // EXCLUSIVE kilit altinda yapilir; version DISKTEKI gercek degerden
      // turetilir (bellek cache'i baska bir surec tarafindan bayatlatilmis
      // olabilir).
      const lock = this.acquireTariffLock(year);
      if (!lock) {
        return { success: false, message: `${year} yili tarifesi su an baska bir islem tarafindan yaziliyor` };
      }
      try {
        if (expected !== undefined && this.versionOnDisk(year) !== expected) {
          return { success: false, message: `${year} yili tarifesi bu sirada degisti` };
        }
        data.year = year;
        data.version = this.nextVersion(year);
        this.keepPreviousText(year, filePath);

        // YAML olarak kaydet — atomik: once temp, sonra rename.
        const yamlContent = yaml.dump(data, { indent: 2, lineWidth: 120 });
        this.atomicWriteFile(filePath, yamlContent);
      } finally {
        this.releaseTariffLock(lock);
      }

      // Cache'i guncelle
      this.tariffs.set(year, data);

      this.logger.log(`Tarife kaydedildi: ${year} (v${data.version})`);
      return { success: true, message: `${year} yili tarifesi kaydedildi` };
    } catch (error) {
      this.logger.error('Tarife kaydetme hatasi:', error);
      return { success: false, message: 'Tarife kaydedilemedi' };
    }
  }

  // ============================================
  // C37 — depolama yardimcilari (release DISI data root)
  // ============================================

  /** `<TARIFFS kovasi>/<yil>.yaml` — yil segmenti fail-closed dogrulanir. */
  private tariffFilePath(year: number): string {
    if (!Number.isInteger(year) || year < 1900 || year > 9999) {
      throw new Error(`Gecersiz tarife yili: ${String(year)}`);
    }
    return this.storage.filePath('TARIFFS', `${year}.yaml`);
  }

  /** Diskteki gercek version degeri (dosya yoksa 0). */
  private readVersionFromDisk(filePath: string): number {
    if (!fs.existsSync(filePath)) return 0;
    try {
      const current = yaml.load(fs.readFileSync(filePath, 'utf8')) as TariffData | undefined;
      const v = current?.version;
      return typeof v === 'number' && Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Diskteki metni değiştirmeden saklar. Uzantı bilerek `.yaml` değildir: tarife yükleyicisi (eski sürümler dahil) dizindeki her
   * `*.yaml` dosyasını yıl tarifesi sayar. Saklanan dosyanın üzerine yazılmaz; aynı metin zaten saklıysa yeniden yazılmaz.
   */
  private keepPreviousText(year: number, filePath: string): void {
    if (!fs.existsSync(filePath)) return;
    const text = fs.readFileSync(filePath, 'utf8');
    const version = this.readVersionFromDisk(filePath);
    for (let copy = 1; ; copy += 1) {
      const kept = this.storage.filePath('TARIFFS', `${year}.v${version}${copy === 1 ? '' : `-${copy}`}.onceki`);
      if (!fs.existsSync(kept)) return this.atomicWriteFile(kept, text);
      if (fs.readFileSync(kept, 'utf8') === text) return;
    }
  }

  /** Ayni dizinde temp yaz + fsync + rename. Kismi dosya nihai ada sahip olmaz. */
  private atomicWriteFile(filePath: string, content: string): void {
    const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tempPath, 'wx');
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* yoksay */ }
      }
      try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch { /* yoksay */ }
      throw error;
    }
  }

  /** Dosya bazli exclusive kilit (cross-process). Alinamazsa null. */
  private acquireTariffLock(year: number): string | null {
    const lockPath = `${this.tariffFilePath(year)}.lock`;
    try {
      fs.closeSync(fs.openSync(lockPath, 'wx'));
      return lockPath;
    } catch {
      return null;
    }
  }

  private releaseTariffLock(lockPath: string): void {
    try { fs.unlinkSync(lockPath); } catch { /* yoksay */ }
  }

  // Tarife geri cek: metin saklanir, yalniz etkin dosya kalkar (R06b S27). `expected` saveTariff'taki gibidir.
  deleteTariff(year: number, expected?: number | null): { success: boolean; message: string } {
    try {
      const filePath = this.tariffFilePath(year);
      const lock = this.acquireTariffLock(year);
      if (!lock) {
        return { success: false, message: `${year} yili tarifesi su an baska bir islem tarafindan yaziliyor` };
      }
      try {
        const version = this.versionOnDisk(year);
        if (version === null || (expected !== undefined && version !== expected)) {
          return { success: false, message: 'Tarife bulunamadi' };
        }
        this.keepPreviousText(year, filePath);
        fs.unlinkSync(filePath);
      } finally {
        this.releaseTariffLock(lock);
      }
      this.tariffs.delete(year);
      this.logger.log(`Tarife geri cekildi: ${year}`);
      return { success: true, message: `${year} yili tarifesi geri cekildi` };
    } catch (error) {
      this.logger.error('Tarife silme hatasi:', error);
      return { success: false, message: 'Tarife silinemedi' };
    }
  }

  /**
   * Yeni yılın şablonu. Harç, pul ve tebligat tutarları her yıl değiştiği için önceki yıldan taşınmaz; boş gelir ve girilene
   * kadar o kalem hesaplanmaz. Nispi oranlar ve kalem adları taşınır. Caller: TariffChangeService.create().
   */
  createEmptyTariff(year: number): TariffData {
    const prevYear = this.tariffs.get(year - 1);
    
    // Onceki yildan kopyala veya bos olustur
    if (prevYear) {
      const copy = JSON.parse(JSON.stringify(prevYear)) as TariffData;
      for (const fee of [...Object.values(copy.fixed_fees), ...Object.values(copy.postage)]) fee.amount = null;
      for (const fee of Object.values(copy.postage)) { delete fee.effective_from; delete fee.earlier; }
      for (const fee of [...Object.values(copy.seizure_fees ?? {}), ...Object.values(copy.sale_fees ?? {})]) delete fee.amount;
      return {
        ...copy,
        year,
        version: 1,
        effective_date: `${year}-01-01`,
      };
    }

    return {
      version: 1,
      year,
      effective_date: `${year}-01-01`,
      fixed_fees: {
        application_fee: { amount: null, label: 'Basvurma Harci', item_type: 'FEE', applies_to: ['ILAMSIZ', 'ILAMLI', 'KAMBIYO'] },
        poa_copy_fee: { amount: null, label: 'Vekalet Suret Harci', item_type: 'FEE', applies_to: ['ILAMSIZ', 'ILAMLI', 'KAMBIYO'] },
        bar_stamp_fee: { amount: null, label: 'Vekalet Pulu', item_type: 'STAMP', applies_to: ['ILAMSIZ', 'ILAMLI', 'KAMBIYO'] },
      },
      rate_fees: {
        ilamsiz_pesin_harc: { rate: 0.005, label: 'Pesin Harc', item_type: 'FEE', base: 'principal_plus_interest', applies_to: ['ILAMSIZ', 'KIRA', 'TAHLIYE', 'REHIN', 'IFLAS'] },
      },
      postage: {
        UETS: { amount: null, label: 'UETS Tebligat', description: 'Elektronik tebligat' },
        NORMAL: { amount: null, label: 'Normal Tebligat', description: 'PTT normal tebligat' },
        FAST: { amount: null, label: 'Hizli Tebligat', description: 'PTT hizli tebligat' },
      },
      penalties: {
        bad_check_compensation: { default_rate: 0.10, max_rate: 0.20, label: 'Karsiliksiz Cek Tazminati' },
      },
    };
  }

  /** Yıl içi ücret dönemleri okunabilir ve eskiden yeniye sıralı mı; dönem yoksa geçerlidir. Caller: isComplete. */
  private periodsInOrder(fee: { effective_from?: unknown; earlier?: unknown }): boolean {
    if (fee.earlier === undefined) return true;
    if (!Array.isArray(fee.earlier) || !fee.earlier.every((period) => typeof period?.amount === 'number' && Number.isFinite(period.amount) && period.amount > 0 && !isZeroAmount(period.amount))) return false;
    const days = [...fee.earlier.map((period) => period.effective_from), fee.effective_from];
    return days.every((day, index) => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && (index === 0 || days[index - 1] < day));
  }

  /** Yazılacak tarife okunabilir ve hesaplanabilir mi: beş bölüm, boş olmayan harç ve posta, sayı olan tutarlar; resmî harç, pul, tebligat ve oran 0 olamaz. Caller: TariffChangeService. */
  isComplete(year: number, data: TariffData): boolean {
    const isObject = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(data) || !REQUIRED_TARIFF_SECTIONS.every((section) => isObject(data[section]))) return false;
    const isAmount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const [fixed, rates, postage] = [data.fixed_fees, data.rate_fees, data.postage].map((section) => Object.values(section as Record<string, any>));
    if (!fixed.length || !postage.length) return false;
    if (!fixed.every((fee) => isAmount(fee?.amount)) || Object.entries(data.fixed_fees).some(isZeroCharge) || !rates.every((fee) => isAmount(fee?.rate) && fee.rate > 0)) return false;
    const stage = [data.seizure_fees, data.sale_fees].filter((section) => section !== undefined);
    if (!stage.every(isObject) || !stage.flatMap((section) => Object.entries(section as Record<string, any>)).every((entry) => isObject(entry[1]) && (entry[1].amount === undefined || (isAmount(entry[1].amount) && !isZeroCharge(entry))))) return false;
    if (!postage.every((fee) => isObject(fee) && (fee.amount === null || (isAmount(fee.amount) && !isZeroAmount(fee.amount))) && this.periodsInOrder(fee))) return false;
    // Tarifedeki eski faiz bölümü hesaba girmez (oran kaynağı `rate_schedule`); gelirse yine okunabilir olmalıdır, bozuk metin yazılmaz.
    const interest = (data as TariffData & { interest_rates?: unknown }).interest_rates;
    const isRateList = (rows: unknown) => Array.isArray(rows) && rows.every((row) => isObject(row) && isAmount(row.rate));
    if (interest !== undefined && !(isObject(interest) && Object.values(interest as object).every((types) => isObject(types) && Object.values(types).every(isRateList)))) return false;
    try {
      this.toSharedFormat({ ...data, year });
      return true;
    } catch {
      return false;
    }
  }

  // JSON'dan tarife import et. Gelmeyen bolum bos sayilmaz: eksik kalir ve yazimdan once reddedilir.
  fromJSON(year: number, jsonData: any): TariffData {
    return {
      version: 1,
      year,
      effective_date: jsonData.effective_date || `${year}-01-01`,
      fixed_fees: jsonData.fixed_fees,
      rate_fees: jsonData.rate_fees,
      postage: jsonData.postage,
      ...(jsonData.seizure_fees === undefined ? {} : { seizure_fees: jsonData.seizure_fees }),
      ...(jsonData.sale_fees === undefined ? {} : { sale_fees: jsonData.sale_fees }),
      ...(jsonData.interest_rates === undefined ? {} : { interest_rates: jsonData.interest_rates }), // hesaba girmez; isComplete denetler
      penalties: jsonData.penalties,
    };
  }

  // Tarifeyi JSON olarak export et
  exportToJSON(year: number): TariffData | null {
    return this.getTariffData(year);
  }
}
