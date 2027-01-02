import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { exportNeedsInstrumentData, instrumentDataUnavailableError } from '../template-engine/uyap-instrument-gate';
import { PrismaService } from '@/prisma/prisma.service';
import { interestCodeUnverifiedMessage } from '../template-engine/interest-code-gate';
import { interestDay, interestRateOf, type UyapInterestLine } from '../template-engine/takip-talebi-interest-parity';
import { practisingCaseLawyers } from '../template-engine/document-party';
import { isPrincipalClaimType } from '../template-engine/template-case-classification';
import { exportedClaims, interestConflictError, interestNameOf, knownInterestNameOf, WRITABLE_INTEREST_TYPES, type ExportedClaimRow } from './uyap-export-claim-rows';
import { UYAP_FAIZ_KODLARI, type UyapFaizKodu } from '../../config/uyap-resmi-kod-listesi';
import { toISO } from '../interest-engine/orchestration/claim-item-input';
import { effectiveClientIdentityColumns } from '../client/client-effective-identity';
import { protectCaseDocumentClients } from '../client/client-document-identity';
import { AuditService } from '../audit/audit.service';
import {
  UyapETakipDosyasi,
  UyapTakipTalebi,
  UyapTaraf,
  UyapVekil,
  UyapKisi,
  UyapAdres,
  UyapAlacakKalemi,
  UyapCekBilgisi,
  UyapSenetBilgisi,
  UyapTarafRolu,
  UyapDosyaTuru,
  UyapTakipTuru,
  UyapTakipYolu,
  UyapAlacakTuru,
} from './uyap-xml.types';
import {
  ClaimItem,
  Client,
  ClientAddress,
  Debtor,
  CaseType,
  ExecutionPath,
  DebtorRole,
  DueType,
  Lawyer,
} from '@prisma/client';
import { documentedPresentmentDate } from '../../common/presentment-day';
import { resolveClientAddress } from '../client/client-address-resolver';

// ClaimItem tipi (schema'da varsa)
interface ClaimItemWithInstrument {
  id: string;
  instrumentType: string;
  serialNo?: string | null;
  bankName?: string | null;
  branchName?: string | null;
  issueDate?: Date | null;
  presentmentDate?: Date | null;
  presentmentDateSource?: string | null;
  maturityDate?: Date | null;
  issuePlace?: string | null;
  paymentPlace?: string | null;
  amount: any; // Decimal
  currency: string;
}

/** Owner kararı 27.12.2026, soru 22-A: takip talebi de durur. */
export const DEFAULT_INTEREST_BLOCK_MESSAGE = `Temerrüt faizi seçili alacak var. ${interestCodeUnverifiedMessage(['temerrüt faizi'])}`;

/**
 * Takip talebiyle KARŞILAŞTIRMADA adı tanınan faiz türleri; kodunun yazılabildiği anlamına gelmez (bkz. mapInterestTypeToCode).
 * Listede olmayan tür fark sayılır ve takip talebini de durdurur (S19-d). TEMERRUT bilerek yoktur (soru 22-A); avans (TICARI / AVANS) ve
 * TTK m. 1530'un kodu resmî listede adıyla doğrulandı (UYAP_INTEREST_CROSSWALK).
 */
export const UYAP_MAPPED_INTEREST_TYPES: ReadonlySet<string> = new Set([
  'YASAL', 'AVANS', 'TICARI', 'TTK_1530', 'BANKA_MEVDUAT', 'KAMU_BANKASI', 'KREDI_KARTI_AKDI', 'KREDI_KARTI_GECIKME', 'REESKONT', 'OZEL',
]);

/**
 * Dışa aktarım satırlarının XML'e yazılan faiz isteği; takip talebiyle fark karşılaştırması bunu okur. Başlangıç, satırda yazılan gündür
 * (dayanağı takip tarihi olan kalemde takip günü); faiz istenmeyen satırda faiz alanı yoktur.
 */
/// <remarks>
/// Çağrıldığı yerler:
///  - UyapExportService.validateCaseForExport() (S19 karşılaştırması), TakipUyapDisputeService.differences() (soru 23-A)
/// </remarks>
export function exportInterestLines(rows: readonly ExportedClaimRow[]): UyapInterestLine[] {
  return rows.map((row) => ({
    ref: row.id,
    principal: isPrincipalClaimType(row.type),
    amount: Number(row.amount),
    currency: row.currency,
    interestType: row.noInterest ? null : interestNameOf(row),
    interestRate: row.noInterest ? null : interestRateOf(row.interestRate),
    interestStartDate: row.noInterest ? null : (row.interestStart ?? interestDay(row.interestStartDate)),
  }));
}

/** Faiz bilgisi eksik satır faizsiz yazılmaz (owner talimatı 27.12.2026: faiz talebi hiçbir yolda sessizce düşmez). */
export const UYAP_INTEREST_INCOMPLETE_CODE = 'FAIZ_BILGISI_EKSIK';
/** Takip talebinin aynı durumdaki koduyla (INTEREST_CONTRADICTORY_CODE) aynı ad. */
export const UYAP_INTEREST_CONFLICT_CODE = 'FAIZ_KAYDI_CELISKILI';
/**
 * CaseType ve subType'ı UYAP TakipTuru'na dönüştür
 */
function mapTakipTuru(type: CaseType, subType: string | null): UyapTakipTuru {
  const typeStr = type as string;
  const subTypeStr = subType || '';

  // Kambiyo takipleri
  if (typeStr.includes('KAMBIYO') || subTypeStr.includes('KAMBIYO')) {
    if (subTypeStr.includes('CEK')) return 'KAMBIYO_CEK';
    if (subTypeStr.includes('SENET')) return 'KAMBIYO_SENET';
    if (subTypeStr.includes('POLICE')) return 'KAMBIYO_POLICE';
    return 'KAMBIYO_SENET';
  }

  // Özel takip türleri
  if (typeStr.includes('KIRA') || subTypeStr.includes('KIRA')) return 'KIRA';
  if (typeStr.includes('NAFAKA') || subTypeStr.includes('NAFAKA')) return 'NAFAKA';
  if (typeStr.includes('IPOTEK')) return 'IPOTEK';
  if (typeStr.includes('REHIN')) return 'REHIN';
  if (typeStr.includes('IFLAS')) return 'IFLAS';

  return 'GENEL_HACIZ';
}

/** Aynı anda eklenen satırlar da hep aynı sırayla yazılır (UyapXmlService ve UyapExportService ile aynı sıra). */
const ADDED_ORDER = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

@Injectable()
export class UyapCaseMapperService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly auditService: AuditService = new AuditService(prisma),
  ) {}

  /**
   * Tek bir case'i UYAP takip talebine dönüştür
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - Testler (tek dosya); toplu üretim mapCasesToETakipDosyasi() aynı iki adımı kullanır
  /// </remarks>
  async mapCaseToTakipTalebi(caseId: string, tenantId: string, actorUserId?: string): Promise<UyapTakipTalebi> {
    return this.toTakipTalebi(await this.readExportableCase(caseId, tenantId), tenantId, actorUserId);
  }

  /** Dosyayı okur ve üretilemeyecekse durur; hiçbir iz yazmaz. */
  private async readExportableCase(caseId: string, tenantId: string) {
    const caseData = await this.prisma.case.findFirst({
      where: { id: caseId, tenantId },
      include: {
        // I07: resmi UYAP çıktısı yapısal ClientAddress'i (varsa) OKUR. I01/I03 ile AYNI
        // sözleşme: yalnız isCurrent=true, isPrimary desc sıralı.
        caseClients: {
          orderBy: ADDED_ORDER,
          include: {
            client: {
              include: {
                addresses: {
                  where: { isCurrent: true },
                  orderBy: [{ isPrimary: 'desc' }, ...ADDED_ORDER],
                },
              },
            },
          },
        },
        debtors: {
          where: { lifecycleStatus: 'ACTIVE' },
          orderBy: ADDED_ORDER,
          include: { debtor: true },
        },
        lawyers: { orderBy: ADDED_ORDER, include: { lawyer: true } },
        claimItems: { orderBy: [{ sortOrder: 'asc' }, ...ADDED_ORDER] }, // takip talebiyle aynı sıra
        caseInstruments: { select: { id: true } },
        dues: { orderBy: ADDED_ORDER },
      },
    });

    if (!caseData) throw new Error('Case bulunamadı');
    if (!caseData.debtors?.length) {
      throw new BadRequestException('Operasyonel çıktı için aktif borçlu bulunmuyor');
    }

    const takipTuru = mapTakipTuru(caseData.type, caseData.subType);
    if (exportNeedsInstrumentData(caseData)) {
      throw instrumentDataUnavailableError();
    }

    // Alacak kalemleri — onaylı değer bağlı kanonik kalemden okunur (owner 19.11.2026): kalem ekranından onaylanan
    // tutar / faiz Due satırına geri yazılmaz; Due'daki eski değer yerine kalemin değeri dışa aktarılır. Bağlı kalemi
    // onayla iptal / feragat edilmiş Due dışa aktarılmaz. Tür eşlemesi (Due alt türü) DEĞİŞMEDİ. Due satırı olmayan
    // kalemler de eklenir.
    const alacakKalemleri = this.mapDuesToAlacakKalemleri(exportedClaims(caseData));
    return { caseData, takipTuru, alacakKalemleri };
  }

  // Y-60 (16-A): alacaklı numarası yalnız görevli kişiye tam; ötekine maskeli + not (aktör yoksa maskeli).
  private async toTakipTalebi(
    { caseData, takipTuru, alacakKalemleri }: Awaited<ReturnType<UyapCaseMapperService['readExportableCase']>>,
    tenantId: string,
    actorUserId?: string,
  ): Promise<UyapTakipTalebi> {
    // Tarafları oluştur
    const taraflar: UyapTaraf[] = [];

    // Alacaklı (müvekkil) - caseClients üzerinden
    const { clients: creditorClients, notice: kimlikNotu } = await protectCaseDocumentClients(
      this.prisma, this.auditService, tenantId, caseData.id, caseData.caseClients.flatMap((cc) => (cc.client ? [cc.client] : [])),
      (client) => [this.mapClientToTaraf(client, 'ALACAKLI').kisi.kimlikNo],
      { actorUserId, document: 'UYAP_E_TAKIP_DISA_AKTARIM', format: 'XML' },
    );
    for (const client of creditorClients) {
      taraflar.push(this.mapClientToTaraf(client, 'ALACAKLI'));
    }

    // Borçlular
    for (const cd of caseData.debtors) {
      const rol = this.mapDebtorRole(cd.role);
      taraflar.push(this.mapDebtorToTaraf(cd.debtor, rol));
    }

    // Çek/Senet bilgileri - claimItems üzerinden
    const cekler: UyapCekBilgisi[] = [];
    const senetler: UyapSenetBilgisi[] = [];

    // claimItems varsa ve instrumentType alanı varsa işle
    if (caseData.claimItems && caseData.claimItems.length > 0) {
      for (const item of caseData.claimItems) {
        const inst = item as any; // Type safety için any kullan
        if (inst.instrumentType === 'CHECK') {
          cekler.push(this.mapInstrumentToCek(inst as ClaimItemWithInstrument, alacakKalemleri));
        } else if (inst.instrumentType === 'BOND') {
          senetler.push(this.mapInstrumentToSenet(inst as ClaimItemWithInstrument, alacakKalemleri));
        }
      }
    }

    // Takip talebi oluştur
    const takipTalebi: UyapTakipTalebi = {
      ...(kimlikNotu ? { kimlikNotu } : {}),
      dosyaBelirleyici: caseData.fileNumber,
      dosyaTuru: this.mapDosyaTuru(caseData.type),
      takipTuru,
      takipYolu: this.mapTakipYolu(caseData.executionPath),
      takipSekli: caseData.type?.includes('ILAMLI') ? 'ILAMLI' : 'ILAMSIZ',
      madde48_4Aciklama: this.generate48_4Aciklama(alacakKalemleri),
      madde48_9Aciklama: caseData.notes || undefined,
      bk84Uygula: false,
      bsmvUygula: false,
      kkdfUygula: false,
      taraflar,
      cekler: cekler.length > 0 ? cekler : undefined,
      senetler: senetler.length > 0 ? senetler : undefined,
    };

    return takipTalebi;
  }

  /**
   * Birden fazla case'i tek bir e-takip dosyasına dönüştür
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - UyapExportService.exportSingleCase() → POST /uyap-export/single ve GET /uyap-export/download/:caseId
  /// - UyapExportService.exportBatchCases() → POST /uyap-export/batch ve POST /uyap-export/batch/download
  /// </remarks>
  async mapCasesToETakipDosyasi(
    caseIds: string[],
    tenantId: string,
    actorUserId?: string,
  ): Promise<UyapETakipDosyasi> {
    // Bütün dosyalar kimlik erişim izi yazılmadan ÖNCE denetlenir: biri durursa XML de iz de oluşmaz
    const exportable: Array<Awaited<ReturnType<UyapCaseMapperService['readExportableCase']>>> = [];
    for (const caseId of caseIds) exportable.push(await this.readExportableCase(caseId, tenantId));
    const takipTalepleri: UyapTakipTalebi[] = [];
    for (const row of exportable) takipTalepleri.push(await this.toTakipTalebi(row, tenantId, actorUserId));

    // Ortak vekiller: dışa aktarılan dosyaların HER BİRİNİN dosya ekibindeki etkin avukatlar (F02 kabul UB-8)
    const ortakVekiller = await this.getOrtakVekiller(caseIds, tenantId);

    return {
      versiyon: '1.0',
      olusturmaTarihi: new Date().toISOString(),
      olusturanSistem: 'HukukPlatform',
      ortakVekiller,
      takipTalepleri,
    };
  }

  // ==========================================
  // TARAF MAPPER'LAR
  // ==========================================

  /**
   * Client'ı UYAP Taraf formatına dönüştür
   */
  private mapClientToTaraf(
    client: Client & { addresses?: ClientAddress[] },
    rol: UyapTarafRolu,
  ): UyapTaraf {
    // Gerçek kişi müvekkil güncel kayıtta PERSON, eski kayıtta INDIVIDUAL (@deprecated) türündedir; ikisi de gerçek
    // kişidir (F02 kabul UB-8: yalnız INDIVIDUAL'ı tanımak PERSON müvekkili TUZEL_KISI + unvan yapıyordu).
    const gercekKisi = client.type === 'PERSON' || client.type === 'INDIVIDUAL';
    // K-EK-20: türü şirkete dönmüş kayıtta eski TCKN dışa aktarılmaz; etkin türün numarası yazılır.
    const identity = effectiveClientIdentityColumns(client);
    const kisi: UyapKisi = {
      kimlikNo: identity.tckn || identity.vkn || '',
      kisiTipi: gercekKisi ? 'GERCEK_KISI' : 'TUZEL_KISI',
    };

    if (gercekKisi) {
      kisi.ad = client.firstName || '';
      kisi.soyad = client.lastName || '';
    } else {
      kisi.unvan = client.companyName || client.displayName || '';
    }

    // Adres — I07: yapısal ClientAddress (varsa) resmi çıktının tek kaynağıdır; yoksa
    // legacy flat kolona AÇIKÇA düşer (resolveClientAddress, §49.6 D05 Stage 1 ile uyumlu).
    const resolved = resolveClientAddress({
      address: client.address,
      city: client.city,
      district: client.district,
      region: client.region,
      postalCode: client.postalCode,
      addresses: client.addresses,
    });
    if (resolved.line) {
      kisi.adres = {
        il: resolved.city || '',
        ilce: resolved.district || '',
        tamAdres: resolved.line,
      };
    }

    kisi.telefon = client.phone || undefined;
    kisi.email = client.email || undefined;

    return { kisi, rol };
  }

  /**
   * Debtor'u UYAP Taraf formatına dönüştür
   */
  private mapDebtorToTaraf(debtor: Debtor, rol: UyapTarafRolu): UyapTaraf {
    const kisi: UyapKisi = {
      kimlikNo: debtor.tckn || debtor.vkn || debtor.identityNo || '',
      kisiTipi: debtor.type === 'INDIVIDUAL' ? 'GERCEK_KISI' : 'TUZEL_KISI',
    };

    if (debtor.type === 'INDIVIDUAL') {
      kisi.ad = debtor.firstName || '';
      kisi.soyad = debtor.lastName || '';
      kisi.babaAdi = debtor.fatherName || undefined;
      kisi.anneAdi = debtor.motherName || undefined;
      kisi.dogumTarihi = toISO(debtor.birthDate) ?? undefined;
      kisi.dogumYeri = debtor.birthPlace || undefined;
    } else if (debtor.type === 'COMPANY') {
      kisi.unvan = debtor.companyName || debtor.name || '';
    } else if (debtor.type === 'PUBLIC_INSTITUTION') {
      kisi.unvan = debtor.institutionName || debtor.name || '';
    } else if (debtor.type === 'ESTATE') {
      // Tereke - murisin bilgileri
      kisi.unvan = `${debtor.deceasedName || debtor.name} Tereke`;
    }

    kisi.telefon = debtor.phone || undefined;
    kisi.email = debtor.email || undefined;

    return { kisi, rol };
  }

  /**
   * DebtorRole'u UYAP TarafRolu'na dönüştür
   *
   * DBP-P2-SEC-P02: mapping, DebtorRole enum'unun tamamini (TASFIYE_MEMURU/IFLAS_MASASI haric)
   * Record tipiyle kapsar - yeni bir DebtorRole degeri eklenip burada unutulursa derleme hatasi
   * verir (exhaustive mapping guard, LRV-02/DBP-P2-SEC-P01 ile ayni desen).
   *
   * TASFIYE_MEMURU / IFLAS_MASASI: mevcut BORCLU sonucu kasitli olarak AS-IS korunur - yeni hedef
   * kod veya semantik icat edilmedi. Bu iki rol ayri bir owner/LDO karari bekler (LRV-02 ile ortak
   * acik karar; DBP-P2-SEC-P02 kapsam disi).
   *
   * Diger 10 rol icin mevcut BORCLU/KEFIL sonuclari da DEGISTIRILMEDI (DBP-P2-SEC-P02 owner
   * karariyla behavior-lock) - bu format'in kendi dar UyapTarafRolu sozlesmesi (6 deger) ve
   * enstruman-ozgu rollerin mapCaseToTakipTalebi() instrument-guard'i tarafindan ayrica
   * korunmasi nedeniyle.
   */
  private mapDebtorRole(role: DebtorRole): UyapTarafRolu {
    if (role === DebtorRole.TASFIYE_MEMURU || role === DebtorRole.IFLAS_MASASI) {
      return 'BORCLU';
    }

    const roleMap: Record<
      Exclude<DebtorRole, typeof DebtorRole.TASFIYE_MEMURU | typeof DebtorRole.IFLAS_MASASI>,
      UyapTarafRolu
    > = {
      [DebtorRole.ASIL_BORCLU]: 'BORCLU',
      [DebtorRole.MUSETEREK_BORCLU]: 'BORCLU',
      [DebtorRole.ADI_KEFIL]: 'KEFIL',
      [DebtorRole.MUTESELSIL_KEFIL]: 'KEFIL',
      [DebtorRole.AVAL]: 'BORCLU',
      [DebtorRole.CIRANTA]: 'BORCLU',
      [DebtorRole.LEHDAR]: 'BORCLU',
      [DebtorRole.KESIDECI]: 'BORCLU',
      [DebtorRole.MUHATAP]: 'BORCLU',
      [DebtorRole.MIRASCI]: 'BORCLU',
    };

    return roleMap[role];
  }

  // ==========================================
  // ALACAK KALEMİ MAPPER'LAR
  // ==========================================

  /**
   * Due listesini UYAP AlacakKalemi formatına dönüştür
   */
  private mapDuesToAlacakKalemleri(dues: ExportedClaimRow[]): UyapAlacakKalemi[] {
    return dues.map((due) => {
      const kalem: UyapAlacakKalemi = {
        tur: this.mapDueType(due.type),
        aciklama: due.description || this.getDueTypeDescription(due.type),
        tutar: Number(due.amount),
        paraBirimi: this.mapCurrency(due.currency),
      };

      const celiski = interestConflictError(due);
      if (celiski) throw new BadRequestException({ code: UYAP_INTEREST_CONFLICT_CODE, message: `${celiski} UYAP dosyası oluşturulmadı.` });

      const faizTuru = knownInterestNameOf(due);
      // Dayanağı takip tarihi olan kalemde gün takip günüdür: eksik sayılmaz
      const baslangicTarihi = due.interestStart ?? interestDay(due.interestStartDate);
      // Bilginin bir parçası yazılıysa faiz istenmiştir: eksiğiyle sessizce faizsiz yazılmaz, çıktı durur.
      const eksik = [
        ...(faizTuru ? [] : ['faiz türü']),
        ...(baslangicTarihi ? [] : ['faiz başlangıç günü']),
      ];
      if (!due.noInterest && eksik.length > 0 && (faizTuru || due.interestTypeCode || baslangicTarihi || due.interestRate !== null && due.interestRate !== undefined)) {
        throw new BadRequestException({
          code: UYAP_INTEREST_INCOMPLETE_CODE,
          message: `Alacak satırında faiz bilgisi eksik (${eksik.join(', ')}): ${kalem.aciklama}. Faiz isteği düşeceği için UYAP dosyası oluşturulmadı.`,
        });
      }

      // Faiz bilgisi ekle
      if (faizTuru && baslangicTarihi && !due.noInterest) {
        kalem.faiz = {
          baslangicTarihi,
          faizTuruKodu: this.mapInterestTypeToCode(faizTuru),
          faizTuruAciklama: this.getInterestTypeDescription(faizTuru),
          faizOrani: due.interestRate ? Number(due.interestRate) : undefined,
        };
      }

      return kalem;
    });
  }

  /**
   * DueType'ı UYAP AlacakTuru'na dönüştür
   */
  private mapDueType(type: DueType): UyapAlacakTuru {
    const typeMap: Partial<Record<DueType, UyapAlacakTuru>> = {
      PRINCIPAL: 'ASIL_ALACAK',
      INTEREST: 'FAIZ',
      EXPENSE: 'DIGER',
      YARGILAMA_GIDERI: 'DIGER',
      VEKALET_UCRETI: 'VEKALET_UCRETI',
      HARC: 'DIGER',
      TAZMINAT: 'DIGER',
      CEZAI_SART: 'DIGER',
      NAFAKA: 'ASIL_ALACAK',
      KIRA: 'ASIL_ALACAK',
      AIDAT: 'ASIL_ALACAK',
      KOMISYON: 'DIGER',
      PRIM: 'DIGER',
      OTHER: 'DIGER',
    };
    return typeMap[type] || 'DIGER';
  }

  /**
   * DueType için Türkçe açıklama
   */
  private getDueTypeDescription(type: DueType): string {
    const descMap: Partial<Record<DueType, string>> = {
      PRINCIPAL: 'Asıl Alacak',
      INTEREST: 'İşlemiş Faiz',
      EXPENSE: 'Masraf',
      YARGILAMA_GIDERI: 'Yargılama Gideri',
      VEKALET_UCRETI: 'Vekalet Ücreti',
      HARC: 'Harç',
      TAZMINAT: 'Tazminat',
      CEZAI_SART: 'Cezai Şart',
      NAFAKA: 'Nafaka',
      KIRA: 'Kira Alacağı',
      AIDAT: 'Aidat',
      KOMISYON: 'Komisyon',
      PRIM: 'Prim/İkramiye',
      OTHER: 'Diğer',
    };
    return descMap[type] || 'Diğer';
  }

  /**
   * Para birimini UYAP formatına dönüştür
   */
  private mapCurrency(currency: string): 'TRY' | 'USD' | 'EUR' | 'GBP' | 'CHF' {
    if (!['TRY', 'USD', 'EUR', 'GBP', 'CHF'].includes(currency)) {
      throw new BadRequestException({ code: 'UYAP_PARA_BIRIMI_KODU_YOK', message: `"${currency || 'boş'}" para biriminin UYAP kodu doğrulanmadı. Başka para birimi yazılmaz; UYAP dosyası oluşturulmadı.` });
    }
    return currency as 'TRY' | 'USD' | 'EUR' | 'GBP' | 'CHF';
  }

  /**
   * Faiz türünü UYAP koduna dönüştür
   */
  private mapInterestTypeToCode(interestType: string): UyapFaizKodu {
    // Temerrüt faizinin UYAP kodu doğrulanmadı; yasal faiz kodu yazılmaz (doğrulama ucu daha önce durdurur, bu son savunmadır)
    if (interestType === 'TEMERRUT') throw new BadRequestException(DEFAULT_INTEREST_BLOCK_MESSAGE);
    // Kodu bilinmeyen tür (ör. sabit oranlı ticari) "Diğer" yazılmaz (S19-d)
    if (!UYAP_MAPPED_INTEREST_TYPES.has(interestType)) throw new BadRequestException(interestCodeUnverifiedMessage([interestType === 'SABIT' ? 'sabit oranlı faiz' : 'bu türde faiz']));
    // Yalnız adı açık olan türlerin kodu vardır (UYAP_INTEREST_CROSSWALK); mevduat, kredi kartı, reeskont ve özel oran için kod yazılmaz (karar 27.12.2026)
    if (!WRITABLE_INTEREST_TYPES.has(interestType)) throw new BadRequestException(interestCodeUnverifiedMessage(['bu türde faiz']));
    const codeMap: Record<string, UyapFaizKodu> = {
      YASAL: 'FAIZT00002',
      AVANS: 'FAIZT00007',
      TICARI: 'FAIZT00007',
      TTK_1530: 'FAIZT00017',
    };
    return codeMap[interestType];
  }

  /** Resmî listedeki ad. */
  private getInterestTypeDescription(interestType: string): string {
    return UYAP_FAIZ_KODLARI[this.mapInterestTypeToCode(interestType)];
  }

  // ==========================================
  // ÇEK / SENET MAPPER'LAR
  // ==========================================

  /**
   * ClaimItem'ı UYAP Çek formatına dönüştür
   */
  private mapInstrumentToCek(
    inst: ClaimItemWithInstrument,
    alacakKalemleri: UyapAlacakKalemi[]
  ): UyapCekBilgisi {
    return {
      seriNo: inst.serialNo || '',
      bankaAdi: inst.bankName || '',
      subeAdi: inst.branchName || undefined,
      kesideTarihi: toISO(inst.issueDate) ?? '',
      ibrazTarihi: toISO(documentedPresentmentDate(inst)) ?? undefined,
      tutar: Number(inst.amount),
      paraBirimi: this.mapCurrency(inst.currency),
      alacakKalemleri,
    };
  }

  /**
   * ClaimItem'ı UYAP Senet formatına dönüştür
   */
  private mapInstrumentToSenet(
    inst: ClaimItemWithInstrument,
    alacakKalemleri: UyapAlacakKalemi[]
  ): UyapSenetBilgisi {
    return {
      senetNo: inst.serialNo || undefined,
      duzenlemeTarihi: toISO(inst.issueDate) ?? '',
      vadeTarihi: toISO(inst.maturityDate) ?? '',
      duzenlemeYeri: inst.issuePlace || undefined,
      odemeYeri: inst.paymentPlace || undefined,
      tutar: Number(inst.amount),
      paraBirimi: this.mapCurrency(inst.currency),
      alacakKalemleri,
    };
  }

  // ==========================================
  // TAKİP TİPİ MAPPER'LAR
  // ==========================================

  /**
   * CaseType'ı UYAP DosyaTuru'na dönüştür
   */
  private mapDosyaTuru(type: CaseType): UyapDosyaTuru {
    if (type.includes('ILAMLI')) {
      if (type.includes('IPOTEK')) return 'ILAMLI_IPOTEK';
      if (type.includes('REHIN')) return 'ILAMLI_REHIN';
      return 'ILAMLI';
    }
    return 'ILAMSIZ';
  }

  /**
   * ExecutionPath'i UYAP TakipYolu'na dönüştür
   */
  private mapTakipYolu(path: ExecutionPath): UyapTakipYolu {
    const pathMap: Partial<Record<ExecutionPath, UyapTakipYolu>> = {
      HACIZ: 'HACIZ',
      IFLAS: 'IFLAS',
      REHIN: 'REHIN',
      IPOTEK: 'HACIZ', // İpotek için haciz yolu
      TAHLIYE: 'TAHLIYE',
    };
    return pathMap[path] || 'HACIZ';
  }

  // ==========================================
  // İİK 48/4 AÇIKLAMA ÜRETİCİ
  // ==========================================

  /**
   * İİK 48/4 için alacak kalemleri açıklaması üret
   * Format: "Asıl Alacak: 10.000,00 TL, İşlemiş Faiz: 1.500,00 TL, ..."
   */
  private generate48_4Aciklama(alacakKalemleri: UyapAlacakKalemi[]): string {
    if (!alacakKalemleri.length) return 'Alacak kalemi belirtilmemiştir.';

    const lines = alacakKalemleri.map((kalem) => {
      const formattedAmount = new Intl.NumberFormat('tr-TR', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(kalem.tutar);

      let line = `${kalem.aciklama}: ${formattedAmount} ${kalem.paraBirimi}`;

      // Faiz bilgisi varsa ekle
      if (kalem.faiz) {
        line += ` (${kalem.faiz.baslangicTarihi} tarihinden itibaren ${kalem.faiz.faizTuruAciklama} işletilecektir)`;
      }

      return line;
    });

    return lines.join(', ');
  }

  // ==========================================
  // ORTAK VEKİL
  // ==========================================

  /**
   * Ortak vekiller: dışa aktarılan dosyaların HER BİRİNİN dosya ekibinde (CaseLawyer) yer alan, aynı bürodaki etkin
   * avukatlar (kesişim); stajyer vekil yazılmaz. Büronun dosya ekibinde olmayan avukatı XML'e girmez; ortak avukat yoksa liste boştur ve büro
   * avukatlarıyla doldurulmaz (F02 kabul UB-8, 21.11.2026 — önceki sürüm büronun bütün etkin avukatlarını yazıyordu).
   * Sıra: büro avukat sırası (sortOrder), eşitlikte kimlik.
   */
  private async getOrtakVekiller(caseIds: string[], tenantId: string): Promise<UyapVekil[]> {
    const uniqueCaseIds = Array.from(new Set(caseIds));
    if (uniqueCaseIds.length === 0) return [];

    const rows = await this.prisma.caseLawyer.findMany({
      where: {
        caseId: { in: uniqueCaseIds },
        case: { tenantId },
        lawyer: { tenantId, isActive: true },
      },
      include: { lawyer: true },
    });

    const byLawyer = new Map<string, { lawyer: Lawyer; caseIds: Set<string> }>();
    for (const row of practisingCaseLawyers(rows)) {
      const entry = byLawyer.get(row.lawyer.id) ?? { lawyer: row.lawyer, caseIds: new Set<string>() };
      entry.caseIds.add(row.caseId);
      byLawyer.set(row.lawyer.id, entry);
    }

    return Array.from(byLawyer.values())
      .filter((entry) => entry.caseIds.size === uniqueCaseIds.length)
      .map((entry) => entry.lawyer)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id))
      .map((lawyer) => this.mapLawyerToVekil(lawyer));
  }

  /**
   * Lawyer'ı UYAP Vekil formatına dönüştür
   */
  private mapLawyerToVekil(lawyer: Lawyer): UyapVekil {
    return {
      baroSicilNo: lawyer.barNumber || '',
      ad: lawyer.name || '',
      soyad: lawyer.surname || '',
      tckn: lawyer.tckn || undefined,
      baroAdi: lawyer.barName || undefined,
      telefon: lawyer.phone || undefined,
      email: lawyer.email || undefined,
    };
  }
}
