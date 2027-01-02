/** Sentetik dosya kurucusu: gerçek motor + gerçek oran sağlayıcı (bellek), yalnız prisma okumaları taklit. */
import { ClaimItemStatus } from '@prisma/client';
import { InterestEngineService } from '../../interest-engine.service';
import { PolicyGateV2Service } from '../../policy-gate/policy-gate-v2.service';
import { SegmentBuilderService } from '../../segments/segment-builder.service';
import { AllocationEngineService } from '../../allocation/allocation-engine.service';
import { TBK100AllocatorService } from '../../allocation/tbk100-allocator.service';
import { ClaimPriorityService } from '../../allocation/claim-priority.service';
import { LegalReportRendererService } from '../../reporter/legal-report-renderer.service';
import { SegmentReporterService } from '../../reporter/segment-reporter.service';
import { AuditWriterService } from '../../audit/audit-writer.service';
import { VersionPinningService } from '../../version/version-pinning.service';
import { RateProviderService } from '../../rates/rate-provider.service';
import { CaseBalanceService } from '../case-balance.service';

export const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

export const engine = () =>
  new InterestEngineService(
    new PolicyGateV2Service(),
    new SegmentBuilderService(),
    new AllocationEngineService(new TBK100AllocatorService(), new ClaimPriorityService()),
    new LegalReportRendererService(new SegmentReporterService()),
    new AuditWriterService(),
    new VersionPinningService(),
  );

export const principal = (id: string, amount: number, start: string | null, extra: Record<string, unknown> = {}) => ({
  id, caseId: 'c1', tenantId: 't1', itemType: 'PRINCIPAL', amount, demandedAmount: null, currency: 'TRY',
  interestAccrualStatus: 'ACCRUES', interestType: null, interestTypeCode: 'LEGAL_3095', interestRate: null,
  interestStartDate: start ? day(start) : null, interestStartDateProvenance: 'DUE_DATE', interestEndDate: null,
  noInterestReason: null, noInterestConfirmedById: null, noInterestConfirmedAt: null,
  dueDate: null, issueDate: null, description: null, isVirtual: false, metadata: null,
  createdAt: day('2024-01-01'), status: ClaimItemStatus.ACTIVE, ...extra,
});

export const interestFree = (id: string, amount: number, extra: Record<string, unknown> = {}) =>
  principal(id, amount, null, {
    interestAccrualStatus: 'NO_INTEREST', interestTypeCode: null, interestStartDateProvenance: null,
    noInterestReason: 'sentetik beyan', noInterestConfirmedById: 'u1', noInterestConfirmedAt: day('2024-01-01'), ...extra,
  });

export const feri = (id: string, itemType: string, amount: number, extra: Record<string, unknown> = {}) =>
  principal(id, amount, null, { itemType, interestAccrualStatus: 'NO_INTEREST', interestTypeCode: null, interestStartDateProvenance: null, ...extra });

export const payment = (id: string, date: string, amount: number, currency = 'TRY') => ({
  id, tenantId: 't1', caseId: 'c1', entryType: 'PAYMENT', status: 'CONFIRMED', amount, currency,
  entryDate: day(date), effectiveDate: null, sourceType: null, reversesLedgerEntryId: null,
});

export const rate = (id: string, from: string, to: string | null, percent: number, interestType = 'LEGAL_3095', currency = 'TRY') => ({
  id, interestType, validFrom: from, validTo: to, annualRate: percent / 100, currency, sourceId: 'test', sourceName: 'TCMB', publishedAt: from,
});

export interface Dossier {
  items: Array<Record<string, unknown>>;
  payments?: Array<Record<string, unknown>>;
  caseRow?: Record<string, unknown>;
  rates?: Array<ReturnType<typeof rate>>;
  /** Ek tablolar: model adı → satırlar. */
  tables?: Record<string, Array<Record<string, unknown>>>;
}

export function balanceService(dossier: Dossier): CaseBalanceService {
  const many = (rows: unknown[] = []) => ({ findMany: async () => rows });
  const prisma = {
    case: {
      findFirst: async () => ({ interestType: 'YASAL', interestStartDate: null, caseDate: day('2025-01-01'), metadata: { interestTypeSource: 'REQUEST_EXPLICIT' }, ...dossier.caseRow }),
    },
    claimItem: many(dossier.items),
    ledgerEntry: many(dossier.payments),
    collection: many([]),
    collectionOverpayment: many([]),
    icrabotTimelineEntry: many([]),
    caseJudgment: many([]),
    ...Object.fromEntries(Object.entries(dossier.tables ?? {}).map(([name, rows]) => [name, many(rows)])),
  };
  const provider = new RateProviderService();
  provider.loadRates((dossier.rates ?? [rate('l1', '2024-01-01', null, 36.5)]) as never);
  return new CaseBalanceService(prisma as never, provider, engine());
}

export const balance = (dossier: Dossier, asOf: string) => balanceService(dossier).computeCaseBalance('t1', 'c1', asOf);
