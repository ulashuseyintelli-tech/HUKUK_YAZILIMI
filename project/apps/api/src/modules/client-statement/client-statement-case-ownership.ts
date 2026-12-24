import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CLIENT_STATEMENT_SOURCE_LABELS, type ClientStatementCurrencySource } from './client-statement-currency-guard';

/**
 * Dosya ekstresinde AİDİYET (Y-77, owner kararı 18-A).
 *
 * Ölçülen kusur: dosya düzeyi üretici masraf talebini ve avans defterini yalnız dosyaya göre okuyordu. Ortak alacaklı B'nin 200 TL
 * masraf ödemesi A'nın 5.000 TL kapanışını 5.200 TL yapıyor, B'nin masraf kalemi adı ve tutarıyla A'nın belgesine yazılıyordu.
 *
 * Kural: dosya ekstresi yalnız belgenin müvekkiline bağlanabilen hareketleri taşır. Avans defteri (`BalanceLedger`) müvekkil alanı
 * taşımaz; sahibi yalnız satırın gösterdiği kayıttan (masraf ödemesi, masraf talebi, dağıtım satırı) türetilir. Türetilemeyen hareket
 * paylaştırılmaz ve yok sayılmaz: dönem sonuna kadar böyle bir hareket varsa ekstre üretilmez (409). Belgenin müvekkili dosyaya bağlıysa
 * ve dosyada başka müvekkil izi yoksa hareketlerin hepsi onundur ve bu denetim hiçbir şeyi değiştirmez.
 */
export const CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED_CODE = 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED' as const;

/** Bakiyeyi oynatan dağıtım satırı türleri (`ClientStatementService.collect` ile aynı küme). */
const BALANCE_LINE_TYPES = ['CLIENT_PAYABLE', 'CLIENT_EXPENSE_REIMBURSEMENT'] as const;

export interface LedgerOwnershipRow {
  readonly id: string;
  readonly type: string;
  readonly source: string | null;
  readonly sourceId: string | null;
  readonly postingKey: string | null;
}

/** Satırın gösterdiği kayıt. EXPENSE_PAYMENT kimliği eski yazımda talep kimliğidir (`expense_payment:<talep>`). */
export type LedgerSourceRef = { readonly kind: 'EXPENSE_PAYMENT' | 'EXPENSE_REQUEST' | 'DISPOSITION_LINE'; readonly id: string };

/**
 * Defter satırının sistemce yazılmış kayıt bağı; yoksa null. Yalnız bilinen yazıcıların (tür, biçim) çiftleri tanınır:
 * ödeme kredisi, ödeme ters kaydı, avukatın karşıladığı talep kredisi ve dağıtımın avans mahsubu. Doğrudan avans yazımının
 * (`advance-credit|` / `advance-debit|`) kaynağı kullanıcının serbest metnidir; kayıt bağı sayılmaz.
 * Callers: resolveCaseStatementLedgerIds.
 */
export function parseLedgerSourceRef(row: LedgerOwnershipRow): LedgerSourceRef | null {
  if (row.postingKey?.startsWith('advance-credit|') || row.postingKey?.startsWith('advance-debit|')) return null;
  const match = /^(expense_payment|expense_request|disposition_line):([^:]+)(:reversal)?$/.exec(row.source ?? '');
  if (!match) return null;
  const [, prefix, id, reversal] = match;
  if (row.sourceId !== null && row.sourceId !== id) return null; // iki bağ çelişiyor
  if (reversal ? prefix !== 'expense_payment' || row.type !== 'DEBIT' : row.type !== 'CREDIT') return null;
  return { kind: prefix === 'expense_payment' ? 'EXPENSE_PAYMENT' : prefix === 'expense_request' ? 'EXPENSE_REQUEST' : 'DISPOSITION_LINE', id };
}

/** Ret metni öteki müvekkilin adını, kalemini, tutarını ya da kayıt sayısını taşımaz. */
export function statementOwnershipUndetermined(sources: readonly ClientStatementCurrencySource[]): ConflictException {
  const where = sources.map((source) => CLIENT_STATEMENT_SOURCE_LABELS[source]).join(', ');
  return new ConflictException({
    code: CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED_CODE,
    message:
      'Ekstre oluşturulamadı: müvekkilin dosyayla bağı yok ya da dosyada başka müvekkilin ilişkisi veya kaydı silinmiş bir hareket ' +
      'var; ekstre bakiyesini etkileyen kayıtlar arasında hangi müvekkile ait olduğu belirlenemeyen hareket bulunuyor — ' +
      `${where}. Bu hareketler müvekkiller arasında paylaştırılmaz ve ` +
      'yok sayılarak kesin bakiye yazılmaz; hiçbir ekstre kaydı oluşturulmadı.',
    sources: [...sources],
  });
}

/**
 * Dosya ekstresine girebilecek avans defteri satırları: `null` = müvekkil dosyaya bağlı (`Case.clientId` ya da `CaseClient`) ve
 * dosyada başka müvekkil izi yok, bütün satırlar (davranış eskisi gibi); liste = yalnız bu müvekkile bağlanan satırlar (dönem sonuna
 * kadar). Bakiyeyi etkileyen bir hareketin sahibi belirlenemiyorsa 409 fırlatır. Yalnız okur.
 *
 * İkinci müvekkil izi: dosyanın müvekkili (`Case.clientId`), herhangi bir rolle dosya bağı, masraf talebi (iptal dahil), alacaklı
 * bağı artık dosyada bulunmayan dağıtım satırı / müvekkile ödeme (dosyadan ayrılmış müvekkil) ya da sistem bağı kaydı bulunamayan
 * veya başka müvekkile giden defter satırı (müvekkili silinmiş ödeme / talep). Müvekkil adlandırmayan satır iz DEĞİLDİR: elle avans,
 * gerçekleşen masraf, tanınmayan eski biçim ve alacaklısı yazılmamış avans mahsubu tek müvekkilli dosyada bakiyeye girmeyi sürdürür.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementService.collect() → create() / supersede() (dosya dalı) üretim öncesi
 * </remarks>
 */
export async function resolveCaseStatementLedgerIds(
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; clientId: string; caseBalanceId: string | null; periodEnd: Date },
): Promise<string[] | null> {
  const { tenantId, caseId, clientId, caseBalanceId, periodEnd } = scope;
  const file = await db.case.findFirst({
    where: { id: caseId, tenantId },
    select: {
      clientId: true,
      caseClients: { select: { id: true, clientId: true } },
      expenseRequests: { where: { tenantId, clientId: { not: clientId } }, select: { id: true }, take: 1 },
    },
  });
  if (!file) return null; // dosya denetimi çağırandadır
  const clientByLink = new Map(file.caseClients.map((link) => [link.id, link.clientId]));

  // Etkin alacaklı: satırınki; tek alacaklılı dağıtımda satır boşsa dağıtımınki (iade doğrulamasıyla aynı türetme).
  type BeneficiaryLine = { caseClientId: string | null; disposition: { beneficiaryScope: string; caseClientId: string | null } };
  const parentLink = (line: BeneficiaryLine) => (line.disposition.beneficiaryScope === 'SINGLE_CASE_CLIENT' ? line.disposition.caseClientId : null);
  const effectiveLink = (line: BeneficiaryLine) => {
    const parent = parentLink(line);
    if (line.caseClientId && parent && line.caseClientId !== parent) return null;
    return line.caseClientId ?? parent;
  };
  /** Satır ya da dağıtımı bu müvekkilden başkasını (dosyada artık bulunmayan bağ dahil) adlandırıyor mu? */
  const namesOtherClient = (line: BeneficiaryLine) => [line.caseClientId, parentLink(line)].some((link) => !!link && clientByLink.get(link) !== clientId);
  const dispositionSelect = { select: { beneficiaryScope: true, caseClientId: true } } as const;
  const lines = await db.collectionDispositionLine.findMany({
    where: {
      type: { in: [...BALANCE_LINE_TYPES] },
      disposition: { tenantId, caseId, status: 'POSTED', manualReversalRequiredAt: null, postedAt: { lte: periodEnd } },
    },
    select: { caseClientId: true, disposition: dispositionSelect },
  });
  const payouts = await db.clientPayout.findMany({
    where: { tenantId, caseId, status: 'RECORDED', paidAt: { lte: periodEnd } },
    select: { caseClientId: true },
    distinct: ['caseClientId'],
  });
  const orphanPayout = payouts.some((payout) => !clientByLink.has(payout.caseClientId));
  const ledger = caseBalanceId
    ? await db.balanceLedger.findMany({
        where: { tenantId, caseBalanceId, createdAt: { lte: periodEnd } },
        select: { id: true, type: true, source: true, sourceId: true, postingKey: true },
      })
    : [];
  const refs = ledger.map((row) => ({ id: row.id, ref: parseLedgerSourceRef(row) }));
  const idsOf = (...kinds: LedgerSourceRef['kind'][]) => [...new Set(refs.flatMap(({ ref }) => (ref && kinds.includes(ref.kind) ? [ref.id] : [])))];

  // Gösterilen kayıt aynı büroda ve AYNI dosyada olmalıdır; değilse bağ kanıt sayılmaz.
  const paymentIds = idsOf('EXPENSE_PAYMENT');
  const payments = paymentIds.length === 0 ? [] : await db.expensePayment.findMany({
    where: { id: { in: paymentIds }, expenseRequest: { tenantId, caseId } },
    select: { id: true, expenseRequest: { select: { clientId: true } } },
  });
  const requestIds = idsOf('EXPENSE_PAYMENT', 'EXPENSE_REQUEST');
  const requests = requestIds.length === 0 ? [] : await db.expenseRequest.findMany({
    where: { id: { in: requestIds }, tenantId, caseId },
    select: { id: true, clientId: true },
  });
  const lineIds = idsOf('DISPOSITION_LINE');
  const offsetLines = lineIds.length === 0 ? [] : await db.collectionDispositionLine.findMany({
    where: { id: { in: lineIds }, disposition: { tenantId, caseId } },
    select: { id: true, caseClientId: true, disposition: dispositionSelect },
  });
  const clientByPayment = new Map(payments.map((payment) => [payment.id, payment.expenseRequest.clientId]));
  const clientByRequest = new Map(requests.map((request) => [request.id, request.clientId]));
  const lineById = new Map(offsetLines.map((line) => [line.id, line]));

  const owned: string[] = [];
  let unownedLedger = false;
  let otherClientInLedger = false;
  for (const { id, ref } of refs) {
    let owner: string | undefined;
    if (ref?.kind === 'DISPOSITION_LINE') {
      const line = lineById.get(ref.id);
      owner = line && clientByLink.get(effectiveLink(line) ?? '');
      if (!line || namesOtherClient(line)) otherClientInLedger = true;
    } else if (ref) {
      owner = (ref.kind === 'EXPENSE_PAYMENT' ? clientByPayment.get(ref.id) : undefined) ?? clientByRequest.get(ref.id);
      if (owner !== clientId) otherClientInLedger = true;
    }
    if (!owner) unownedLedger = true;
    else if (owner === clientId) owned.push(id);
  }

  const linked = file.clientId === clientId || file.caseClients.some((link) => link.clientId === clientId);
  const otherClient =
    (!!file.clientId && file.clientId !== clientId) ||
    file.caseClients.some((link) => link.clientId !== clientId) ||
    file.expenseRequests.length > 0 ||
    orphanPayout ||
    lines.some(namesOtherClient) ||
    otherClientInLedger;
  if (linked && !otherClient) return null;

  const undetermined = new Set<ClientStatementCurrencySource>();
  if (orphanPayout) undetermined.add('ClientPayout');
  if (lines.some((line) => {
    const link = effectiveLink(line);
    const owner = link ? clientByLink.get(link) : undefined;
    // Alacaklısı satırda yazılı olmayan pay ekstreye okunmaz: bu müvekkilinse sessizce eksik bakiye doğardı.
    return !owner || (owner === clientId && !line.caseClientId);
  })) undetermined.add('CollectionDisposition');
  if (unownedLedger) undetermined.add('BalanceLedger');
  if (undetermined.size > 0) throw statementOwnershipUndetermined([...undetermined].sort());
  return owned;
}
