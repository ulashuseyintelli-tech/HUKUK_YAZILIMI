import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { effectiveClientIdentityColumns, effectiveClientIdentityNo } from '../client/client-effective-identity';
import { isClientObjectInScope } from '../client/client-object-scope';
import type { TemplateData } from './template-engine.service';

export const DRAFT_CLIENT_IDENTITY_AUDIT_ACTION = 'DRAFT_DOCUMENT_CLIENT_IDENTITY_ACCESS';

type DraftCreditor = TemplateData['creditors'][number] & { clientId?: string };
/** `caseId`: kullanıcının numara için seçtiği dosya; seçilmediyse kayıtlı hiçbir numara yazılmaz. */
export type DraftActor = { tenantId: string; userId: string; format: 'PDF' | 'WORD' | 'XML' | 'TEXT' | 'UDF'; caseId?: string };

const isMasked = (value?: string): boolean => !!value && value.includes('*');

/**
 * Yazılan değerin kayıtta aranacak biçimleri: olduğu gibi, ayraçsız, yalnız rakam ("T.C. 100 000 001 46" da eşleşir), her bir parçası ve
 * rakamların içindeki bütün 10 / 11 haneli diziler: numaranın başına ya da sonuna yazılan ek ("10000000146-1") eşleşmeyi bozmaz.
 */
const lookupForms = (value?: string): string[] => {
  const raw = value?.normalize('NFKC').trim() ?? '';
  const digits = raw.replace(/\D/g, '');
  const windows = [10, 11].flatMap((size) => Array.from({ length: Math.max(0, digits.length - size + 1) }, (_, at) => digits.slice(at, at + size)));
  const forms = [raw, raw.replace(/[^\p{L}\p{N}]/gu, ''), digits, ...raw.split(/[^\p{L}\p{N}]+/u), ...windows];
  return [...new Set(forms.flatMap((form) => [form, form.toUpperCase()]).filter(Boolean))];
};

/** Olağan rakamlara çevrilemeyen başka yazı rakamı ya da denetlenemeyecek uzunluk: değer kayıtla karşılaştırılamaz. */
const isUncheckable = (value?: string): boolean => !!value && (value.length > 200 || /[^\P{Nd}0-9]/u.test(value.normalize('NFKC')));

/**
 * Y-60 (owner kararı 16-A): kayıtlı müvekkilin tam TCKN / VKN'si taslak takip talebine YALNIZ sunucuda yazılır.
 *
 * Ekran numara değil `clientId` gönderir. Owner kararı 27.12.2026, soru 33 (A): önce dosya seçilir; tam numara yalnız SEÇİLEN dosyada
 * görevli olan etkin kullanıcının belgesine, yalnız o dosyanın müvekkili için yazılır (K16, `client-object-scope.ts`; VIEWER ve büro dışı
 * müvekkil dahil değildir). Müvekkilin başka dosyasında görevli olmak yetmez. Dosya seçilmediyse ya da ötekilerde alan boş
 * kalır ve belge nedenini söyler. Numara yanıt gövdesine, hataya ya da günlüğe ayrıca yazılmaz. Her erişim denemesi
 * denetim izine girer; iz yazılamazsa belge de verilmez.
 *
 * R06b S24: elle yazılan numara da aynı kurala girer. Numara kayıtlı bir müvekkile uyuyor ve kullanıcı o müvekkilin seçilen dosyasında
 * görevli değilse basılmaz. Not nedeni kaydın varlığını söylemeden yazar; ayrıntı denetim izindedir.
 */
@Injectable()
export class DraftClientIdentityService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  /**
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - TemplateEngineController.downloadTakipTalebiPdf() / downloadTakipTalebiWord() / downloadTakipTalebiXml()
   * /// </remarks>
   */
  async resolve(data: TemplateData, actor: DraftActor): Promise<TemplateData> {
    const notices: string[] = [];
    const creditors: TemplateData['creditors'] = [];
    for (const { clientId, ...creditor } of (data.creditors ?? []) as DraftCreditor[]) {
      if (clientId === undefined) {
        const typed = await this.checkTyped(creditor, actor);
        creditors.push(typed.creditor);
        if (typed.notice) notices.push(typed.notice);
        continue;
      }
      const identity = await this.readIdentity(clientId, actor);
      creditors.push({
        ...creditor,
        identityNo: identity?.tckn ?? undefined,
        taxNo: identity?.vkn ?? undefined,
        taxOffice: (identity?.vkn ? identity.taxOffice : null) ?? undefined,
      });
      if (!identity && !actor.caseId) notices.push(`${creditor.name}: tam numara için önce bu müvekkilin görevli olduğunuz bir dosyasını seçin.`);
      else if (!identity) notices.push(`${creditor.name}: bu müvekkilin tam kimlik numarasını görme yetkiniz yok.`);
      else if (!identity.tckn && !identity.vkn) {
        // Birleşik alandaki numara pasaport olabilir: T.C. kimlik / vergi numarası diye basılmaz, nota da yazılmaz.
        notices.push(`${creditor.name}: ${identity.hasOtherNumber ? 'kayıttaki numara T.C. kimlik / vergi numarası alanında değil; elle ekleyin.' : 'müvekkil kaydında numara yok.'}`);
      }
    }
    return this.withNotices(data, creditors, notices);
  }

  /**
   * Metin / JSON dönen taslak uçları: kayıtlı numarayı OKUMAZ ve yazmaz, yalnız elle yazılan numarayı `resolve` ile aynı denetimden geçirir.
   *
   * /// <remarks>
   * /// Çağrıldığı yerler:
   * /// - TemplateEngineController.generateTakipTalebi() / previewTakipTalebi() / downloadTakipTalebi() / generateTakipTalebiUdf()
   * /// </remarks>
   */
  async checkTypedNumbers(data: TemplateData, actor: DraftActor): Promise<TemplateData> {
    const notices: string[] = [];
    const creditors: TemplateData['creditors'] = [];
    for (const row of data.creditors ?? []) {
      const { creditor, notice } = await this.checkTyped(row, actor);
      creditors.push(creditor);
      if (notice) notices.push(notice);
    }
    return this.withNotices(data, creditors, notices);
  }

  private withNotices(data: TemplateData, creditors: TemplateData['creditors'], notices: string[]): TemplateData {
    return {
      ...data,
      creditors,
      // İstemciden gelen not kullanılmaz; yalnız sunucunun kararı yazılır.
      draftIdentityNotice: notices.length ? `Alacaklının T.C. kimlik / vergi numarası yazılmadı. ${notices.join(' ')}` : undefined,
    };
  }

  /** Numarayı kullanıcının yazdığı alacaklı. Maskeli değer ve kapsam dışı müvekkilin numarası kimlik numarası gibi basılmaz. */
  private async checkTyped<T extends TemplateData['creditors'][number]>(creditor: T, actor: DraftActor): Promise<{ creditor: T; notice?: string }> {
    if (isMasked(creditor.identityNo) || isMasked(creditor.taxNo)) {
      return { creditor: { ...creditor, identityNo: undefined, taxNo: undefined }, notice: `${creditor.name}: numara maskeli gönderildi.` };
    }
    // Her alan ayrı denetlenir: bir alandaki numaranın yetkisi öteki alana geçmez.
    const forms = { identityNo: lookupForms(creditor.identityNo), taxNo: lookupForms(creditor.taxNo) };
    const numbers = [...new Set([...forms.identityNo, ...forms.taxNo])];
    const refused = numbers.length ? await this.refusedNumbers(numbers, actor) : new Set<string>();
    const closed = (['identityNo', 'taxNo'] as const).filter((field) => isUncheckable(creditor[field]) || forms[field].some((form) => refused.has(form)));
    if (!closed.length) return { creditor };
    return {
      creditor: { ...creditor, ...Object.fromEntries(closed.map((field) => [field, undefined])) },
      notice: `${creditor.name}: numara doğrulanamadı; yetkili incelemesi gerekir.`,
    };
  }

  /** Büroda kayıtlı olup eşleştiği kayıtların hiçbiri kullanıcının kapsamında olmayan numaralar. Eşleşen her kayıt için iz yazılır. */
  private refusedNumbers(numbers: string[], actor: DraftActor): Promise<Set<string>> {
    const { tenantId, userId, format, caseId } = actor;
    return this.prisma.$transaction(async (tx) => {
      const matches = await tx.client.findMany({
        where: { tenantId, OR: [{ tckn: { in: numbers } }, { vkn: { in: numbers } }, { identityNo: { in: numbers } }] },
        select: { id: true, tckn: true, vkn: true, identityNo: true },
        orderBy: { id: 'asc' },
      });
      const printable = new Map<string, boolean>();
      for (const { id, ...columns } of matches) {
        const inScope = await this.isInSelectedCase(tx, actor, id);
        for (const number of Object.values(columns)) if (number) printable.set(number, inScope || !!printable.get(number));
        await this.audit.logInTransaction(tx, {
          tenantId,
          userId,
          action: DRAFT_CLIENT_IDENTITY_AUDIT_ACTION,
          entityType: 'CLIENT',
          entityId: id,
          actorType: 'USER',
          decisionResult: inScope ? 'ALLOW' : 'DENY',
          metadata: { document: 'TAKIP_TALEBI_TASLAK', format, typedByUser: true, ...(caseId ? { caseId } : {}) },
        });
      }
      return new Set([...printable].filter(([, allowed]) => !allowed).map(([number]) => number));
    });
  }

  /** Soru 33 (A): dosya seçilmediyse kapalı; seçildiyse kullanıcı O dosyada görevli ve müvekkil o dosyanın tarafı olmalıdır. */
  private async isInSelectedCase(tx: Prisma.TransactionClient, { tenantId, userId, caseId }: DraftActor, clientId: string): Promise<boolean> {
    return !!caseId && isClientObjectInScope(tx, tenantId, userId, clientId, caseId);
  }

  private readIdentity(clientId: string, actor: DraftActor) {
    const { tenantId, userId, format, caseId } = actor;
    return this.prisma.$transaction(async (tx) => {
      const allowed = await this.isInSelectedCase(tx, actor, clientId);
      const client = allowed
        ? await tx.client.findFirst({ where: { id: clientId, tenantId }, select: { type: true, tckn: true, vkn: true, identityNo: true, taxOffice: true } })
        : null;
      const identity = client ? { ...effectiveClientIdentityColumns(client), hasOtherNumber: !!effectiveClientIdentityNo(client), taxOffice: client.taxOffice } : null;
      await this.audit.logInTransaction(tx, {
        tenantId,
        userId,
        action: DRAFT_CLIENT_IDENTITY_AUDIT_ACTION,
        entityType: 'CLIENT',
        entityId: clientId,
        actorType: 'USER',
        decisionResult: identity ? 'ALLOW' : 'DENY',
        metadata: { document: 'TAKIP_TALEBI_TASLAK', format, tckn: !!identity?.tckn, vkn: !!identity?.vkn, ...(caseId ? { caseId } : {}) },
      });
      return identity;
    });
  }
}
