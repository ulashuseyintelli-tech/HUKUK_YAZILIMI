import { applyDecorators, CanActivate, ExecutionContext, ForbiddenException, Injectable, Optional, SetMetadata, UseGuards } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { journalFinanceSubject } from '../accounting-journal/accounting-journal-case-scope';
import { assertClientFinanceVisible, CLIENT_FINANCE_SCOPE_DENIED, CLIENT_FINANCE_SCOPE_META, type FinanceSubject } from './client-finance-scope';
import { lockFinanceAuthorityInTx } from './second-finance-approver';
import { assertCaseInViewScope } from '../case/case-view-scope';
import { resolveWorkScope } from './work-scope-permission.service';

type Db = Prisma.TransactionClient;
type Resolver = (db: Db, tenantId: string, id: string) => Promise<FinanceSubject | null>;
const ofCase = (row: { caseId: string } | null): FinanceSubject | null => row && { cases: { id: row.caseId } };
const ofParty = async (db: Db, tenantId: string, caseClientId: string | undefined): Promise<FinanceSubject | null> => {
  const party = caseClientId ? await db.caseClient.findFirst({ where: { id: caseClientId, case: { tenantId } }, select: { clientId: true } }) : null;
  return party && { clientIds: [party.clientId] };
};

/**
 * Uçtaki kimlikten mali ilgililer. Dağıtım, ödeme ve mali bildirim kayıtları dosyanın tahsilat toplamını taşır: müvekkili tek olsa da
 * dosyanın BÜTÜN müvekkilleri aranır. Ücret sözleşmesi, müvekkil düzeyi (genel) ekstre ve para birimi başına set yalnız kendi müvekkilinindir.
 */
export const CLIENT_FINANCE_SUBJECTS = {
  client: async (_db, _tenantId, id) => ({ clientIds: [id] }),
  case: async (_db, _tenantId, id) => ({ cases: { id } }),
  caseClient: ofParty,
  caseFeeAgreement: async (db, tenantId, id) =>
    ofParty(db, tenantId, (await db.caseFeeAgreement.findFirst({ where: { id, tenantId }, select: { caseClientId: true } }))?.caseClientId),
  clientOffset: async (db, tenantId, id) => {
    const row = await db.clientOffset.findFirst({ where: { id, tenantId }, select: { clientId: true } });
    return row && { clientIds: [row.clientId] };
  },
  // Soru 61 (A): borçludan tahsilat, alacak kalemi ve haciz konan haricî dosya kendi dosyasının bütün müvekkillerini ister.
  collection: async (db, tenantId, id) => ofCase(await db.collection.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  claimItem: async (db, tenantId, id) => ofCase(await db.claimItem.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  externalCase: async (db, tenantId, id) =>
    ofCase((await db.externalCase.findFirst({ where: { id, tenantId }, select: { caseDebtor: { select: { caseId: true } } } }))?.caseDebtor ?? null),
  collectionDisposition: async (db, tenantId, id) => ofCase(await db.collectionDisposition.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  clientPayoutManualReversal: async (db, tenantId, id) => ofCase(await db.clientPayoutManualReversal.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  clientApproval: async (db, tenantId, id) => ofCase(await db.clientApprovalRequest.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  clientStatement: async (db, tenantId, id) => {
    const row = await db.clientStatement.findFirst({ where: { id, tenantId }, select: { caseId: true, clientId: true } });
    return row && (row.caseId ? { cases: { id: row.caseId } } : { clientIds: [row.clientId] });
  },
  clientStatementNativeSet: async (db, tenantId, id) => {
    const row = await db.clientStatementNativeSet.findFirst({ where: { id, tenantId }, select: { clientId: true } });
    return row && { clientIds: [row.clientId] };
  },
  expenseBlockReason: async (db, tenantId, id) => ofCase(await db.expenseBlockReason.findFirst({ where: { id, tenantId }, select: { caseId: true } })),
  accountingJournalEntry: async (db, tenantId, id) => {
    const row = await db.accountingJournalEntry.findFirst({
      where: { id, tenantId }, select: { caseId: true, lines: { select: { caseId: true, clientId: true, caseClientId: true } } },
    });
    return row && journalFinanceSubject([{ caseId: row.caseId, clientId: null, caseClientId: null }, ...row.lines]);
  },
  disclosureVersion: async (db, tenantId, id) =>
    ofCase((await db.clientFinancialDisclosureVersion.findFirst({ where: { id, tenantId }, select: { disclosure: { select: { caseId: true } } } }))?.disclosure ?? null),
} satisfies Record<string, Resolver>;
export type ClientFinanceSubjectKind = keyof typeof CLIENT_FINANCE_SUBJECTS;

/**
 * Kaydından çözülen mali ilgililerin iznini, para yazan işlemin başında ve izin değişikliği kilidi altında yeniden okur. Kural
 * `assertClientFinanceVisibleInTx`'tir; ilgililer giriş kapısının AYNI çözümüdür. Bulunamayan kayıtta uç kendi 404'ünü verir.
 *
 * <remarks>
 * Çağrıldığı yerler: CollectionService.update / requestCancel, CaseFeeAgreementService.create / update / terminate,
 * ClientPayoutManualReversalService.close, AccountingJournalReversalService.reverseEntry.
 * </remarks>
 */
export async function assertClientFinanceOfRecordInTx(tx: Db, tenantId: string, userId: string | null | undefined, kind: ClientFinanceSubjectKind, id: string): Promise<void> {
  await lockFinanceAuthorityInTx(tx, tenantId, 'USE');
  const subject = await (CLIENT_FINANCE_SUBJECTS[kind] as Resolver)(tx, tenantId, id);
  if (subject) await assertClientFinanceVisible(tx, tenantId, userId, subject);
}

type Meta = { kind: ClientFinanceSubjectKind; param: string; from: 'params' | 'query' | 'body' };

/**
 * Soru 17 (B) — kendi süzgeci olmayan mali uçların kapısı. Kural `client-finance-scope.ts`'tedir. Dosya kapsamı dekoratörünün ÜSTÜNE
 * yazılır: önce kapsam (kapsam dışı dosya kendi 404'ünü alır), sonra mali izin. Kayıttan çözülen türde bulunamayan kayıt ile izinsiz
 * kayıt AYNI 403'ü alır; dosya ve müvekkil kimliği kişinin zaten gördüğü kayıtlardır. Büronun bütün müvekkillerine izinli kişiden
 * gizlenecek kayıt yoktur: bulunamayan kayıtta ona "izniniz yok" denmez, uç kendi 404'ünü verir (kapsam dışı kayıtla aynı yanıt).
 * Dosya kimliği alan uçta dosyanın görünürlüğünü bu kapı da mali izinden önce sorar: dekoratör sırası ya da eksik kapsam dekoratörü
 * dosyanın varlığını ele veremez.
 * Kendi kimliğiyle açılan kayıtta kapsam kapısı (`CaseObjectViewScopeGuard`) aynı ayrımı 404'ten önce sorar.
 */
@Injectable()
export class ClientFinanceScopeGuard implements CanActivate {
  constructor(@Optional() private readonly prisma?: PrismaService, @Optional() private readonly reflector?: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const meta = this.reflector?.get<Meta>(CLIENT_FINANCE_SCOPE_META, context.getHandler());
    const req = context.switchToHttp().getRequest();
    const id = meta && req[meta.from]?.[meta.param];
    const tenantId = req.user?.tenantId;
    if (meta?.kind === 'case' && tenantId && typeof id === 'string' && id) {
      await assertCaseInViewScope(this.prisma, { resolve: resolveWorkScope as never }, tenantId, req.user?.id, id);
    }
    const subject = this.prisma && meta && tenantId && typeof id === 'string' && id
      ? await (CLIENT_FINANCE_SUBJECTS[meta.kind] as Resolver)(this.prisma, tenantId, id) : null;
    if (!subject && !(this.prisma && meta && tenantId && typeof id === 'string' && id)) throw new ForbiddenException(CLIENT_FINANCE_SCOPE_DENIED);
    await assertClientFinanceVisible(this.prisma, tenantId, req.user?.id, subject ?? { office: true });
    return true;
  }
}

/** Ör. `@ClientFinanceScoped('case', 'caseId')`, `@ClientFinanceScoped('collectionDisposition', 'id')`. */
export function ClientFinanceScoped(kind: ClientFinanceSubjectKind, param: string, from: Meta['from'] = 'params') {
  const meta: Meta = { kind, param, from };
  return applyDecorators(SetMetadata(CLIENT_FINANCE_SCOPE_META, meta), UseGuards(ClientFinanceScopeGuard));
}
