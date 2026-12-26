import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { effectiveClientIdentityColumns, effectiveClientIdentityNo } from '../client/client-effective-identity';
import { isClientObjectInScope } from '../client/client-object-scope';
import type { TemplateData } from './template-engine.service';

export const DRAFT_CLIENT_IDENTITY_AUDIT_ACTION = 'DRAFT_DOCUMENT_CLIENT_IDENTITY_ACCESS';

type DraftCreditor = TemplateData['creditors'][number] & { clientId?: string };
export type DraftActor = { tenantId: string; userId: string; format: 'PDF' | 'WORD' | 'XML' | 'TEXT' | 'UDF' };

const isMasked = (value?: string): boolean => !!value && value.includes('*');

/** Yazılan değerin kayıtta aranacak biçimleri: olduğu gibi, ayraçsız ve yalnız rakam ("T.C. 100 000 001 46" da eşleşir). */
const lookupForms = (value?: string): string[] => {
  const raw = value?.trim() ?? '';
  return [...new Set([raw, raw.replace(/[^\p{L}\p{N}]/gu, ''), raw.replace(/\D/g, '')].filter(Boolean))];
};

/**
 * Y-60 (owner kararı 16-A): kayıtlı müvekkilin tam TCKN / VKN'si taslak takip talebine YALNIZ sunucuda yazılır.
 *
 * Ekran numara değil `clientId` gönderir. Tam numara, müvekkilin en az bir dosyasında görevli olan etkin kullanıcının
 * belgesine yazılır (K16, `client-object-scope.ts`; VIEWER ve büro dışı müvekkil dahil değildir). Ötekilerde alan boş
 * kalır ve belge nedenini söyler. Numara yanıt gövdesine, hataya ya da günlüğe ayrıca yazılmaz. Her erişim denemesi
 * denetim izine girer; iz yazılamazsa belge de verilmez.
 *
 * R06b S24 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): elle yazılan numara da aynı kurala girer. Numara, kullanıcının
 * görevli olmadığı kayıtlı bir müvekkile uyuyorsa basılmaz. Not nedeni kaydın varlığını söylemeden yazar; ayrıntı denetim izindedir.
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
      if (!identity) notices.push(`${creditor.name}: bu müvekkilin tam kimlik numarasını görme yetkiniz yok.`);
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
    const blank = { ...creditor, identityNo: undefined, taxNo: undefined };
    if (isMasked(creditor.identityNo) || isMasked(creditor.taxNo)) return { creditor: blank, notice: `${creditor.name}: numara maskeli gönderildi.` };
    const numbers = [...new Set([...lookupForms(creditor.identityNo), ...lookupForms(creditor.taxNo)])];
    if (!numbers.length || (await this.mayPrintTyped(numbers, actor))) return { creditor };
    return { creditor: blank, notice: `${creditor.name}: numara doğrulanamadı; yetkili incelemesi gerekir.` };
  }

  /** Numara büroda kayıtlı değilse ya da kayıtlardan biri kullanıcının kapsamındaysa basılabilir. Eşleşen her kayıt için iz yazılır. */
  private mayPrintTyped(numbers: string[], { tenantId, userId, format }: DraftActor): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const matches = await tx.client.findMany({
        where: { tenantId, OR: [{ tckn: { in: numbers } }, { vkn: { in: numbers } }, { identityNo: { in: numbers } }] },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      let allowed = matches.length === 0;
      for (const { id } of matches) {
        const inScope = await isClientObjectInScope(tx, tenantId, userId, id);
        allowed ||= inScope;
        await this.audit.logInTransaction(tx, {
          tenantId,
          userId,
          action: DRAFT_CLIENT_IDENTITY_AUDIT_ACTION,
          entityType: 'CLIENT',
          entityId: id,
          actorType: 'USER',
          decisionResult: inScope ? 'ALLOW' : 'DENY',
          metadata: { document: 'TAKIP_TALEBI_TASLAK', format, typedByUser: true },
        });
      }
      return allowed;
    });
  }

  private readIdentity(clientId: string, { tenantId, userId, format }: DraftActor) {
    return this.prisma.$transaction(async (tx) => {
      const allowed = await isClientObjectInScope(tx, tenantId, userId, clientId);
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
        metadata: { document: 'TAKIP_TALEBI_TASLAK', format, tckn: !!identity?.tckn, vkn: !!identity?.vkn },
      });
      return identity;
    });
  }
}
