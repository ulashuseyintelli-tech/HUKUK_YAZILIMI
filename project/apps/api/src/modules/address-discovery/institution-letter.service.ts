import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { AddressSource } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { AddressNotice, inResponseTransaction, recordInstitutionAddress, UNKNOWN_CITY } from '../debtor/institution-address';
import { letterResponseSubject, responseSubjectNotice } from './address-response-subject';
import { confirmedRegistryRows } from '../owner-confirmation/legal-review';
import { applyRegistryEvidence, letterRegistryRow, readRegistryEvidence, registryEvidenceNotice, registryEvidenceText } from './registry-evidence';
import { CaseDebtorLifecycleGuardService } from '../case-debtor-lifecycle-guard/case-debtor-lifecycle-guard.service';
import {
  CreateInstitutionLetterDto,
  MarkLetterAsSentDto,
  MarkLetterAsRespondedDto,
  InstitutionType,
  INSTITUTION_LETTER_TEMPLATES,
} from './dto/institution-letter.dto';

@Injectable()
export class InstitutionLetterService {
  private readonly logger = new Logger(InstitutionLetterService.name);

  constructor(
    private prisma: PrismaService,
    private caseDebtorLifecycleGuard: CaseDebtorLifecycleGuardService,
  ) {}

  /**
   * Kurum yazısı oluştur
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.createInstitutionLetter() → POST /address-discovery/institution-letter (kurum yazısı oluşturma)
  /// </remarks>
  async createLetter(tenantId: string, dto: CreateInstitutionLetterDto) {
    await this.caseDebtorLifecycleGuard.assertActiveByCaseDebtorId(tenantId, dto.caseDebtorId);

    // CaseDebtor'u doğrula
    const caseDebtor = await this.prisma.caseDebtor.findFirst({
      where: { id: dto.caseDebtorId },
      include: {
        case: {
          select: {
            tenantId: true,
            fileNumber: true,
            executionFileNumber: true,
            executionOffice: { select: { name: true, city: true } },
          },
        },
        debtor: {
          select: {
            id: true,
            name: true,
            identityNo: true,
            type: true,
          },
        },
      },
    });

    if (!caseDebtor || caseDebtor.case.tenantId !== tenantId) {
      throw new NotFoundException('Borçlu bulunamadı');
    }

    // Şablon bilgilerini al
    const template = INSTITUTION_LETTER_TEMPLATES[dto.institution];
    if (!template) {
      throw new BadRequestException('Geçersiz kurum türü');
    }

    // Yazı türü geçerli mi?
    if (!(template.letterTypes as readonly string[]).includes(dto.letterType)) {
      throw new BadRequestException(
        `Bu kurum için geçerli yazı türleri: ${template.letterTypes.join(', ')}`
      );
    }

    // Varsayılan konu ve içerik
    const subject = dto.subject || template.defaultSubject;
    const body = dto.body || this.generateLetterBody(dto.institution, dto.letterType, {
      debtorName: caseDebtor.debtor.name,
      debtorIdentityNo: caseDebtor.debtor.identityNo,
      caseNumber: caseDebtor.case.executionFileNumber || caseDebtor.case.fileNumber,
      executionOffice: caseDebtor.case.executionOffice?.name,
    });

    const letter = await this.prisma.institutionLetter.create({
      data: {
        tenantId,
        caseDebtorId: dto.caseDebtorId,
        institution: dto.institution,
        letterType: dto.letterType,
        subject,
        body,
        status: 'DRAFT',
      },
      include: {
        caseDebtor: {
          include: {
            debtor: { select: { id: true, name: true } },
            case: { select: { id: true, fileNumber: true } },
          },
        },
      },
    });

    this.logger.log(
      `Kurum yazısı oluşturuldu: ${template.name} - ${caseDebtor.debtor.name}`
    );

    return letter;
  }

  /**
   * Yazıyı gönderildi olarak işaretle
   */
  async markAsSent(tenantId: string, letterId: string, dto: MarkLetterAsSentDto) {
    const letter = await this.prisma.institutionLetter.findFirst({
      where: { id: letterId, tenantId },
    });

    if (!letter) {
      throw new NotFoundException('Yazı bulunamadı');
    }

    if (letter.status !== 'DRAFT') {
      throw new BadRequestException('Sadece taslak yazılar gönderilebilir');
    }

    return this.prisma.institutionLetter.update({
      where: { id: letterId },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        sentMethod: dto.sentMethod,
      },
    });
  }

  /**
   * Yanıt alındı olarak işaretle
   */
  async markAsResponded(
    tenantId: string,
    letterId: string,
    dto: MarkLetterAsRespondedDto,
    userId?: string,
  ) {
    const letter = await this.prisma.institutionLetter.findFirst({
      where: { id: letterId, tenantId },
      include: {
        caseDebtor: { include: { debtor: { select: { id: true, type: true } } } },
      },
    });

    if (!letter) {
      throw new NotFoundException('Yazı bulunamadı');
    }

    if (letter.status !== 'SENT') {
      throw new BadRequestException('Sadece gönderilmiş yazılara yanıt kaydedilebilir');
    }

    const debtor = letter.caseDebtor.debtor;
    const addressSource = this.getAddressSourceFromInstitution(letter.institution as InstitutionType);
    const subject = letterResponseSubject(letter.institution, letter.letterType, debtor.type);
    // Kaynak sistem ve sorgu tarihi yalnız nüfus adres yanıtında anlam taşır (soru 24-B); yanıt notuna yazılır.
    const row = letterRegistryRow(letter.institution, letter.letterType, debtor.type);
    const evidence = row && readRegistryEvidence(dto);

    // Durum ve adresler tek işlemdir; yalnız hâlâ yanıt bekleyen yazı sonuçlanır (R03D-10).
    return inResponseTransaction(this.prisma, debtor.id, async (tx) => {
      const respondedAt = new Date();
      const { count } = await tx.institutionLetter.updateMany({
        where: { id: letterId, tenantId, status: 'SENT' },
        data: {
          status: 'RESPONDED',
          respondedAt,
          responseNotes: evidence ? [dto.responseNotes, registryEvidenceText(evidence)].filter(Boolean).join('\n') : dto.responseNotes,
          addressesFound: dto.addressesFound || dto.addresses?.length || 0,
        },
      });
      if (!count) throw new BadRequestException('Sadece gönderilmiş yazılara yanıt kaydedilebilir');

      const addressNotices: AddressNotice[] = []; // doğrulanmamış kalan her adresin nedeni
      const reported: { addressId: string; street: string; city: string; district?: string }[] = [];
      for (const addr of dto.addresses ?? []) {
        const text = { street: addr.fullAddress.substring(0, 200), city: addr.city || UNKNOWN_CITY, district: addr.district };
        // Idempotent: aynı metinli satır varsa yenisi açılmaz. Yalnız borçlunun kendi adresini bildiren yanıt doğrular.
        const { address, notice } = await recordInstitutionAddress(tx, {
          tenantId,
          debtorId: debtor.id,
          fullText: addr.fullAddress,
          ...text,
          source: addressSource,
          verifiedSource: `Kurum Yazısı - ${letterId}`,
          notDebtorAddress: subject.kind === 'DEBTOR' ? undefined : subject.about,
        }, respondedAt);
        if (notice) addressNotices.push(notice);
        reported.push({ addressId: address.id, ...text });
      }
      const registryDecision = row && reported.length
        ? await applyRegistryEvidence(tx, { row, evidence, requestedAt: letter.sentAt, addresses: reported, tenantId, actorUserId: userId })
        : undefined;

      const responded = await tx.institutionLetter.findUniqueOrThrow({ where: { id: letterId } });
      return { ...responded, addressNotices, ...(registryDecision && { registryDecision }) };
    });
  }

  /**
   * Yanıt yok olarak işaretle
   */
  async markAsNoResponse(tenantId: string, letterId: string) {
    const letter = await this.prisma.institutionLetter.findFirst({
      where: { id: letterId, tenantId },
    });

    if (!letter) {
      throw new NotFoundException('Yazı bulunamadı');
    }

    return this.prisma.institutionLetter.update({
      where: { id: letterId },
      data: { status: 'NO_RESPONSE' },
    });
  }

  /**
   * Borçlu için yazıları getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getInstitutionLetters() → GET /address-discovery/institution-letter/debtor/:caseDebtorId (kurum yazısı geçmişi)
  /// </remarks>
  async getLettersForDebtor(tenantId: string, caseDebtorId: string) {
    const letters = await this.prisma.institutionLetter.findMany({
      where: { tenantId, caseDebtorId },
      include: {
        caseDebtor: { select: { lifecycleStatus: true, debtor: { select: { type: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const confirmed = await confirmedRegistryRows(this.prisma, tenantId);
    return letters.map((letter: any) => ({
      ...letter,
      caseDebtorLifecycleStatus: letter.caseDebtor?.lifecycleStatus,
      caseDebtorLifecycleLabel: letter.caseDebtor?.lifecycleStatus,
      addressNotice: responseSubjectNotice(letterResponseSubject(letter.institution, letter.letterType, letter.caseDebtor?.debtor?.type)),
      registryEvidence: registryEvidenceNotice(confirmed, letterRegistryRow(letter.institution, letter.letterType, letter.caseDebtor?.debtor?.type)),
    }));
  }

  /**
   * Tek bir yazıyı getir
   */
  /// <remarks>
  /// Çağrıldığı yerler:
  /// - AddressDiscoveryController.getInstitutionLetter() → GET /address-discovery/institution-letter/:letterId (kurum yazısı detayı)
  /// </remarks>
  async getLetter(tenantId: string, letterId: string) {
    const letter = await this.prisma.institutionLetter.findFirst({
      where: { id: letterId, tenantId },
      include: {
        caseDebtor: {
          include: {
            debtor: { select: { id: true, name: true, identityNo: true } },
            case: { select: { id: true, fileNumber: true } },
          },
        },
      },
    });

    if (!letter) {
      throw new NotFoundException('Yazı bulunamadı');
    }

    return {
      ...letter,
      caseDebtorLifecycleStatus: letter.caseDebtor?.lifecycleStatus,
      caseDebtorLifecycleLabel: letter.caseDebtor?.lifecycleStatus,
    };
  }

  /**
   * Yazıyı sil (sadece taslak)
   */
  async deleteLetter(tenantId: string, letterId: string) {
    const letter = await this.prisma.institutionLetter.findFirst({
      where: { id: letterId, tenantId },
    });

    if (!letter) {
      throw new NotFoundException('Yazı bulunamadı');
    }

    if (letter.status !== 'DRAFT') {
      throw new BadRequestException('Sadece taslak yazılar silinebilir');
    }

    await this.prisma.institutionLetter.delete({ where: { id: letterId } });
    return { success: true };
  }

  /**
   * Kurum şablonlarını getir
   */
  getInstitutionTemplates() {
    return Object.entries(INSTITUTION_LETTER_TEMPLATES).map(([key, value]) => ({
      institution: key,
      ...value,
    }));
  }

  /**
   * Yazı içeriği oluştur
   */
  private generateLetterBody(
    institution: InstitutionType,
    letterType: string,
    data: {
      debtorName: string;
      debtorIdentityNo?: string | null;
      caseNumber: string;
      executionOffice?: string;
    }
  ): string {
    const identityInfo = data.debtorIdentityNo
      ? `T.C. Kimlik No / Vergi No: ${data.debtorIdentityNo}`
      : '';

    const baseText = `
Sayın Yetkili,

${data.executionOffice || 'İcra Müdürlüğü'} ${data.caseNumber} sayılı dosyamızda borçlu olarak kayıtlı bulunan;

Borçlu: ${data.debtorName}
${identityInfo}

hakkında aşağıda belirtilen bilgilerin tarafımıza iletilmesini rica ederiz.
`.trim();

    const requestText = this.getRequestTextByType(institution, letterType);

    return `${baseText}\n\n${requestText}\n\nBilgilerinize arz ederiz.\n\nSaygılarımızla,`;
  }

  private getRequestTextByType(institution: InstitutionType, letterType: string): string {
    const requests: Record<string, Record<string, string>> = {
      [InstitutionType.SGK]: {
        ADRES_SORGU: 'Borçlunun SGK kayıtlarında yer alan güncel adres bilgisi',
        ISYERI_SORGU: 'Borçlunun çalıştığı işyeri adres ve iletişim bilgileri',
        EMEKLI_SORGU: 'Borçlunun emeklilik durumu ve maaş bilgileri',
      },
      [InstitutionType.VERGI_DAIRESI]: {
        ADRES_SORGU: 'Borçlunun vergi kayıtlarında yer alan güncel adres bilgisi',
        MUKELLEFIYET_SORGU: 'Borçlunun vergi mükellefiyet durumu ve işyeri adresi',
      },
      [InstitutionType.TICARET_SICILI]: {
        ADRES_SORGU: 'Şirketin ticaret sicilinde kayıtlı güncel merkez adresi',
        ORTAK_SORGU: 'Şirket ortaklarının kimlik ve adres bilgileri',
        YETKILI_SORGU: 'Şirket yetkililerinin kimlik ve adres bilgileri',
      },
      [InstitutionType.BELEDIYE]: {
        ADRES_SORGU: 'Borçlunun belediye kayıtlarında yer alan adres bilgisi',
        EMLAK_SORGU: 'Borçlu adına kayıtlı gayrimenkul bilgileri',
      },
      [InstitutionType.TAPU]: {
        GAYRIMENKUL_SORGU: 'Borçlu adına kayıtlı taşınmaz bilgileri',
      },
      [InstitutionType.NUFUS]: {
        ADRES_SORGU: 'Borçlunun nüfus kayıtlarında yer alan yerleşim yeri adresi',
        AILE_SORGU: 'Borçlunun aile fertlerinin kimlik ve adres bilgileri',
      },
    };

    return requests[institution]?.[letterType] || 'İlgili bilgilerin tarafımıza iletilmesi';
  }

  /** Geçersiz etiket derlenmez. Tapu'nun kendi etiketi yoktur; başka kurumun etiketi verilmez, yanıtın referansı verifiedSource'tadır. */
  private getAddressSourceFromInstitution(institution: InstitutionType): AddressSource {
    const mapping: Record<InstitutionType, AddressSource> = {
      [InstitutionType.SGK]: 'SGK_LETTER',
      [InstitutionType.VERGI_DAIRESI]: 'VERGI_LETTER',
      [InstitutionType.TICARET_SICILI]: 'TICARET_SICILI_LETTER',
      [InstitutionType.BELEDIYE]: 'BELEDIYE_LETTER',
      [InstitutionType.TAPU]: 'USER_INPUT',
      [InstitutionType.NUFUS]: 'MERNIS',
    };
    return mapping[institution];
  }
}
