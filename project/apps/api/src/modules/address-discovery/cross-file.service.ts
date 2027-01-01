import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { findOrCreateDebtorAddress } from '@/common/address-hash.util'; // RFA-006 adres dedup
import { addressVerificationFields, AddressVerificationBasis, recordedOriginAfter, typeColumnsFor } from '../debtor/address-verification-basis';
import { attemptsInForce } from '../debtor/service-status-history';

export interface CrossFileMatch {
  caseId: string;
  caseFileNumber: string;
  caseDebtorId: string;
  debtorName: string;
  matchType: 'TCKN' | 'VKN' | 'MERSIS' | 'NAME';
}

export interface CrossFileAddressDto {
  addressId: string;
  street: string;
  city: string;
  district?: string;
  fullText?: string;
  source: string;
  verified: boolean;
  /** Doğrulamanın dayanağı; doğrulanmamış adreste yok */
  verificationBasis?: AddressVerificationBasis;
  /** Doğrulanmamış adres borçlunun kendi adresini bildirmeyen bir kurum yanıtından geldiyse o adresin tanımı */
  responseOrigin?: string;
  confidenceScore?: number;
  fromCaseId: string;
  fromCaseFileNumber: string;
  lastUsedAt?: Date;
  notificationSuccess?: boolean;
}

@Injectable()
export class CrossFileService {
  private readonly logger = new Logger(CrossFileService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Aynı borçluyu diğer dosyalarda bul (TCKN/VKN bazlı)
   *
   * F02 P3 tarama S4 (owner kararı 09.11.2026): `caseFilter` verilirse (bayrak açıkken) eşleşmeler yalnız aktöre
   * görünen dosyalardan gelir; verilmezse davranış bugünküyle aynıdır.
   */
  async findSameDebtor(tenantId: string, debtorId: string, caseFilter?: Prisma.CaseWhereInput): Promise<CrossFileMatch[]> {
    const caseScope = caseFilter ? { case: caseFilter } : {};
    const debtor = await this.prisma.debtor.findFirst({
      where: { id: debtorId, tenantId },
      select: {
        id: true,
        name: true,
        tckn: true,
        vkn: true,
        mersisNo: true,
        type: true,
      },
    });

    if (!debtor) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    const matches: CrossFileMatch[] = [];

    // TCKN ile eşleşme (gerçek kişi)
    if (debtor.tckn) {
      const tcknMatches = await this.prisma.caseDebtor.findMany({
        where: {
          debtor: {
            tenantId,
            tckn: debtor.tckn,
            id: { not: debtorId },
          },
          ...caseScope,
        },
        include: {
          case: { select: { id: true, fileNumber: true } },
          debtor: { select: { name: true } },
        },
      });

      for (const match of tcknMatches) {
        matches.push({
          caseId: match.case.id,
          caseFileNumber: match.case.fileNumber,
          caseDebtorId: match.id,
          debtorName: match.debtor.name,
          matchType: 'TCKN',
        });
      }
    }

    // VKN ile eşleşme (tüzel kişi)
    if (debtor.vkn) {
      const vknMatches = await this.prisma.caseDebtor.findMany({
        where: {
          debtor: {
            tenantId,
            vkn: debtor.vkn,
            id: { not: debtorId },
          },
          ...caseScope,
        },
        include: {
          case: { select: { id: true, fileNumber: true } },
          debtor: { select: { name: true } },
        },
      });

      for (const match of vknMatches) {
        // Duplicate kontrolü
        if (!matches.some(m => m.caseDebtorId === match.id)) {
          matches.push({
            caseId: match.case.id,
            caseFileNumber: match.case.fileNumber,
            caseDebtorId: match.id,
            debtorName: match.debtor.name,
            matchType: 'VKN',
          });
        }
      }
    }

    // MERSİS ile eşleşme
    if (debtor.mersisNo) {
      const mersisMatches = await this.prisma.caseDebtor.findMany({
        where: {
          debtor: {
            tenantId,
            mersisNo: debtor.mersisNo,
            id: { not: debtorId },
          },
          ...caseScope,
        },
        include: {
          case: { select: { id: true, fileNumber: true } },
          debtor: { select: { name: true } },
        },
      });

      for (const match of mersisMatches) {
        if (!matches.some(m => m.caseDebtorId === match.id)) {
          matches.push({
            caseId: match.case.id,
            caseFileNumber: match.case.fileNumber,
            caseDebtorId: match.id,
            debtorName: match.debtor.name,
            matchType: 'MERSIS',
          });
        }
      }
    }

    return matches;
  }

  /**
   * Diğer dosyalardaki adresleri getir
   */
  async getAddressesFromOtherCases(
    tenantId: string,
    debtorId: string,
    currentCaseId: string,
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<CrossFileAddressDto[]> {
    // Aynı borçluyu bul (F02 P3 tarama S4: süzgeç verilirse yalnız görünen dosyalar; kaynak dosya da görünen dosyalardan seçilir)
    const matches = await this.findSameDebtor(tenantId, debtorId, caseFilter);
    
    if (matches.length === 0) {
      return [];
    }

    const otherDebtorIds = matches.map(m => m.caseDebtorId);
    
    // Diğer dosyalardaki borçluların adreslerini al
    const otherCaseDebtors = await this.prisma.caseDebtor.findMany({
      where: { id: { in: otherDebtorIds } },
      select: { debtorId: true, caseId: true },
    });

    const debtorIds = [...new Set(otherCaseDebtors.map(cd => cd.debtorId))];

    // Bu borçluların adreslerini al
    const addresses = await this.prisma.debtorAddress.findMany({
      where: {
        debtorId: { in: debtorIds },
      },
      include: {
        debtor: {
          include: {
            caseDebtors: {
              where: { caseId: { not: currentCaseId }, ...(caseFilter ? { case: caseFilter } : {}) },
              include: {
                case: { select: { id: true, fileNumber: true } },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              take: 1,
            },
          },
        },
        // F09 Y-48: son kullanım / tebliğ bilgisi de yalnız görünen dosyalardan gelir.
        serviceHistory: {
          ...(caseFilter ? { where: { caseDebtor: { case: caseFilter } } } : {}),
          orderBy: { actionDate: 'desc' },
          select: { id: true, caseDebtorId: true, note: true, toStatus: true, actionDate: true },
        },
      },
    });
    const attempts = new Set(await attemptsInForce(this.prisma, tenantId, addresses.flatMap((address) => address.serviceHistory)));

    // Mevcut dosyadaki adresleri al (duplicate kontrolü için)
    const currentDebtor = await this.prisma.debtor.findUnique({
      where: { id: debtorId },
      include: { debtorAddresses: { select: { street: true, city: true } } },
    });

    const currentAddressKeys = new Set(
      currentDebtor?.debtorAddresses.map(a => `${a.street}-${a.city}`) || []
    );

    // Sonuçları formatla
    const result: CrossFileAddressDto[] = [];

    for (const address of addresses) {
      const addressKey = `${address.street}-${address.city}`;
      
      // Mevcut dosyada zaten varsa atla
      if (currentAddressKeys.has(addressKey)) {
        continue;
      }

      const fromCase = address.debtor.caseDebtors[0]?.case;
      if (!fromCase) continue;

      const lastService = address.serviceHistory.find((row) => attempts.has(row));

      result.push({
        addressId: address.id,
        street: address.street,
        city: address.city,
        district: address.district || undefined,
        fullText: address.fullText || undefined,
        source: address.source,
        verified: address.verified,
        ...addressVerificationFields(address, address.debtor.type),
        confidenceScore: address.confidenceScore || undefined,
        fromCaseId: fromCase.id,
        fromCaseFileNumber: fromCase.fileNumber,
        lastUsedAt: lastService?.actionDate,
        notificationSuccess: lastService?.toStatus === 'DELIVERED',
      });
    }

    // Güven skoruna göre sırala
    return result.sort((a, b) => (b.confidenceScore || 0) - (a.confidenceScore || 0));
  }

  /**
   * Adresi mevcut dosyaya kopyala
   *
   * K-EK-09: `caseFilter` verilirse (bayrak açıkken) kaynak ve hedef borçlu aktöre görünen en az bir dosyada olmalıdır;
   * değilse var olmayan kayıtla aynı 404 döner ve hiçbir satır yazılmaz.
   */
  async copyAddressToCase(
    tenantId: string,
    sourceAddressId: string,
    targetDebtorId: string,
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<any> {
    const inVisibleCase = caseFilter ? { caseDebtors: { some: { case: caseFilter } } } : {};

    // Kaynak adresi al. `findUnique` bilerek: gövde kimliği tekil metin olmak zorunda (eksik / nesne kimlik süzgeç sayılmaz).
    const sourceAddress = await this.prisma.debtorAddress.findUnique({
      where: { id: sourceAddressId, debtor: { tenantId, ...inVisibleCase } },
    });

    if (!sourceAddress) {
      throw new NotFoundException('Kaynak adres bulunamadı');
    }

    // Hedef borçluyu doğrula
    const targetDebtor = await this.prisma.debtor.findUnique({
      where: { id: targetDebtorId, tenantId, ...inVisibleCase },
    });

    if (!targetDebtor) {
      throw new NotFoundException('Hedef borçlu bulunamadı');
    }

    // RFA-006: normalize hash dedup (eski zayıf street+city findFirst yerine). Idempotent.
    const { address: newAddress, created } = await findOrCreateDebtorAddress(this.prisma, {
      debtorId: targetDebtorId,
      type: sourceAddress.type,
      subType: sourceAddress.subType,
      source: 'CROSS_FILE',
      street: sourceAddress.street,
      city: sourceAddress.city,
      district: sourceAddress.district,
      postalCode: sourceAddress.postalCode,
      country: sourceAddress.country,
      fullText: sourceAddress.fullText,
      canApply21_2: typeColumnsFor(sourceAddress, sourceAddress.type).canApply21_2,
      legalPriority: 'LOW', // Cross-file adresler düşük öncelikli
      verified: false, // Yeni dosyada doğrulanmamış
      verifiedSource: addressVerificationFields(sourceAddress).responseOrigin ? sourceAddress.verifiedSource : undefined, // kime ait yanıttan geldiği kopyada da görünür
      recordedOrigin: recordedOriginAfter(sourceAddress), // kaynağın saha teyidi kopyaya geçmez, kökeni geçer
      isPrimary: false,
      notes: `Dosya ${sourceAddressId} kaynağından kopyalandı`,
      confidenceScore: Math.max((sourceAddress.confidenceScore || 0) - 20, 10), // Skor düşür
    });

    if (!created) {
      return {
        success: false,
        message: 'Bu adres zaten mevcut',
        existingAddressId: newAddress.id,
      };
    }

    this.logger.log(`Adres kopyalandı: ${sourceAddressId} -> ${newAddress.id}`);

    return {
      success: true,
      newAddressId: newAddress.id,
      address: newAddress,
    };
  }

  /**
   * Başka dosyada farklı adres var mı kontrol et (uyarı için)
   */
  async hasDifferentAddressInOtherCase(
    tenantId: string,
    debtorId: string,
    currentCaseId: string,
  ): Promise<boolean> {
    const otherAddresses = await this.getAddressesFromOtherCases(
      tenantId,
      debtorId,
      currentCaseId,
    );

    return otherAddresses.length > 0;
  }

  /**
   * Cross-file adres sayısını getir (badge için)
   */
  async getCrossFileAddressCount(
    tenantId: string,
    debtorId: string,
    currentCaseId: string,
    caseFilter?: Prisma.CaseWhereInput,
  ): Promise<number> {
    const addresses = await this.getAddressesFromOtherCases(
      tenantId,
      debtorId,
      currentCaseId,
      caseFilter,
    );
    return addresses.length;
  }
}
