import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { effectiveClientIdentityColumns, effectiveClientIdentityNo } from '../client/client-effective-identity';
import { isClientObjectInScope } from '../client/client-object-scope';
import type { TemplateData } from './template-engine.service';

export const DRAFT_CLIENT_IDENTITY_AUDIT_ACTION = 'DRAFT_DOCUMENT_CLIENT_IDENTITY_ACCESS';

type DraftCreditor = TemplateData['creditors'][number] & { clientId?: string };
export type DraftActor = { tenantId: string; userId: string; format: 'PDF' | 'WORD' | 'XML' };

const isMasked = (value?: string): boolean => !!value && value.includes('*');

/**
 * Y-60 (owner kararı 16-A): kayıtlı müvekkilin tam TCKN / VKN'si taslak takip talebine YALNIZ sunucuda yazılır.
 *
 * Ekran numara değil `clientId` gönderir. Tam numara, müvekkilin en az bir dosyasında görevli olan etkin kullanıcının
 * belgesine yazılır (K16, `client-object-scope.ts`; VIEWER ve büro dışı müvekkil dahil değildir). Ötekilerde alan boş
 * kalır ve belge nedenini söyler. Numara yanıt gövdesine, hataya ya da günlüğe ayrıca yazılmaz. Her erişim denemesi
 * denetim izine girer; iz yazılamazsa belge de verilmez.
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
        // Henüz kaydedilmemiş alacaklı: numarayı kullanıcı yazdı. Maskeli değer kimlik numarası gibi basılmaz.
        const masked = isMasked(creditor.identityNo) || isMasked(creditor.taxNo);
        creditors.push(masked ? { ...creditor, identityNo: undefined, taxNo: undefined } : creditor);
        if (masked) notices.push(`${creditor.name}: numara maskeli gönderildi.`);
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
    return {
      ...data,
      creditors,
      // İstemciden gelen not kullanılmaz; yalnız sunucunun kararı yazılır.
      draftIdentityNotice: notices.length ? `Alacaklının T.C. kimlik / vergi numarası yazılmadı. ${notices.join(' ')}` : undefined,
    };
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
