import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { financeManagerId, lockFinanceAuthorityInTx } from '../work-scope-permission/second-finance-approver';
import { isTextApproved, lastDecisionOf, type TextDecision } from './document-text-approval';
import { DOCUMENT_TEXT_KEYS, documentText, documentTextDigest, type DocumentTextKey } from './document-text-registry';
import { documentTextSample } from './document-text-samples';

export const TEXT_APPROVER_REQUIRED = {
  code: 'BELGE_METNI_ONAY_YETKISI_YOK',
  message: 'Belge metnini yalnız büronun mali yetki sahibi onaylayabilir ve onayı geri alabilir; yönetici olmak yetmez.',
} as const;
export const TEXT_CHANGED = {
  code: 'BELGE_METNI_DEGISTI',
  message: 'Metin siz ekranı açtıktan sonra değişti; karar yazılmadı. Sayfayı yenileyip yeni metni okuyun.',
} as const;

export interface TextDecisionInput {
  surum: string;
  /** Ekranda görülen metnin özeti. */
  ozet: string;
  karar: TextDecision;
  not?: string;
}

/** Belge metinlerinin onayı: tek tek metin sürümüne, büronun tek mali yetki sahibi verir; metin değişirse onay kendiliğinden düşer. */
@Injectable()
export class DocumentTextApprovalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /// <remarks>Çağrıldığı yerler: DocumentTextController.list() → GET /document-texts; decide() yanıtı.</remarks>
  async list(tenantId: string, userId: string) {
    const [events, managerId] = await Promise.all([
      this.prisma.documentTextApproval.findMany({ where: { tenantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      financeManagerId(this.prisma, tenantId),
    ]);
    const people = await this.prisma.user.findMany({ where: { tenantId, id: { in: [...new Set(events.map((event) => event.decidedById))] } }, select: { id: true, name: true, surname: true } });
    const nameOf = (id: string) => people.filter((person) => person.id === id).map((person) => `${person.name} ${person.surname}`.trim())[0] ?? 'Silinmiş kullanıcı';
    return {
      kararVerebilir: managerId === userId,
      metinler: DOCUMENT_TEXT_KEYS.map((key) => {
        const text = documentText(key);
        const last = lastDecisionOf(events, key);
        const approved = isTextApproved(last, key);
        return {
          anahtar: key, baslik: text.title, neZaman: text.usedWhen, dayanak: text.basis, surum: text.version, ozet: documentTextDigest(key), ornek: documentTextSample(key),
          durum: approved ? 'ONAYLI' : last?.decision === 'ONAY' ? 'METIN_DEGISTI' : 'ONAY_BEKLIYOR',
          onaysizkenBelgeDurur: !text.explanationOnly,
          gecmis: events.filter((event) => event.textKey === key)
            .map((event) => ({ karar: event.decision, surum: event.version, kim: nameOf(event.decidedById), ne_zaman: event.createdAt.toISOString(), not: event.note, metin: event.fullText })),
        };
      }),
    };
  }

  /** Kararı ekler; önceki kayıt değişmez. Yetki, metin sürümü ve son durum aynı işlemde, kilit altında okunur. */
  /// <remarks>Çağrıldığı yerler: DocumentTextController.decide() → POST /document-texts/:anahtar/karar.</remarks>
  async decide(tenantId: string, userId: string, textKey: string, input: TextDecisionInput) {
    const key = DOCUMENT_TEXT_KEYS.find((known) => known === textKey);
    await this.prisma.$transaction(async (tx) => {
      await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
      if ((await financeManagerId(tx, tenantId)) !== userId) throw new ForbiddenException(TEXT_APPROVER_REQUIRED);
      if (!key) throw new NotFoundException('Belge metni bulunamadı.');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`belge-metni:${tenantId}`}, 0))`;
      if (input.surum !== documentText(key).version || input.ozet !== documentTextDigest(key)) throw new ConflictException(TEXT_CHANGED);
      const last = await tx.documentTextApproval.findFirst({ where: { tenantId, textKey: key }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      const approved = isTextApproved(last ?? undefined, key);
      if (approved === (input.karar === 'ONAY')) {
        throw new ConflictException({ code: 'BELGE_METNI_KARARI_AYNI', message: approved ? 'Bu metin zaten onaylı.' : 'Bu metnin geri alınacak geçerli onayı yok.' });
      }
      const row = await tx.documentTextApproval.create({
        data: {
          tenantId, textKey: key, version: input.surum, digest: input.ozet, decision: input.karar, fullText: documentTextSample(key), note: input.not?.trim() || null, decidedById: userId,
          // Aynı milisaniyede iki karar sıralanamazdı
          createdAt: new Date(Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1)),
        },
      });
      await this.audit.logInTransaction(tx, {
        tenantId, userId, action: input.karar === 'ONAY' ? 'DOCUMENT_TEXT_APPROVED' : 'DOCUMENT_TEXT_APPROVAL_REVOKED', entityType: 'DOCUMENT_TEXT', entityId: row.id, actorType: 'USER',
        metadata: { textKey: key, version: input.surum, digest: input.ozet },
      });
    });
    return this.list(tenantId, userId);
  }
}
