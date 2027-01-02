import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { completedExpensePaymentReversalWhere } from '../expense-request/expense-payment-reversal-completed';
import { CLIENT_STATEMENT_SOURCE_LABELS, type ClientStatementCurrencySource } from './client-statement-currency-guard';

/**
 * Dosya ekstresinde AİDİYET (Y-77, owner kararı 18-A).
 *
 * Ölçülen kusur: dosya düzeyi üretici masraf talebini ve avans defterini yalnız dosyaya göre okuyordu. Ortak alacaklı B'nin 200 TL
 * masraf ödemesi A'nın 5.000 TL kapanışını 5.200 TL yapıyor, B'nin masraf kalemi adı ve tutarıyla A'nın belgesine yazılıyordu.
 *
 * Kural: dosya ekstresi yalnız belgenin müvekkiline bağlanabilen hareketleri taşır. Avans defteri (`BalanceLedger`) müvekkil alanı
 * taşımaz; sahibi satırın gösterdiği kayıttan (masraf ödemesi, masraf talebi, dağıtım satırı) türetilir, böyle bir bağı yoksa ayrı
 * sahip kaydından (`BalanceLedgerOwner`, FINAL R04 K2-A) okunur. Belirlenemeyen hareket
 * paylaştırılmaz ve yok sayılmaz: dönem sonuna kadar böyle bir hareket varsa ekstre üretilmez (409). Belgenin müvekkili dosyaya bağlıysa
 * ve dosyada başka müvekkil izi yoksa hareketlerin hepsi onundur ve bu denetim hiçbir şeyi değiştirmez. Tek istisna K7'dir: kaynağı
 * silinmiş / çelişen satır, sahibi kaydedilmiş olsa da, tek müvekkilli dosyada da ekstreyi durdurur. S10 aynı sonucu kaynağı başka biçimde
 * doğrulanamayan satıra da uygular; satır başka müvekkilinse ve onunla sınırlıysa bu müvekkilin ekstresini durdurmaz.
 */
export const CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED_CODE = 'CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED' as const;

/**
 * S10 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): avans satırının kaynağı neden doğrulanamadı.
 * MISSING_RECORD: gösterdiği kayıt bu dosyada yok · UNVERIFIABLE_TEXT: elle yazılmış / bozuk yazılmış kaynak · NO_RECORD_ID: sistem adı var, kayıt
 * numarası yok · RECORD_MISMATCH: kayıt var ama tutar, yön ya da teklik tutmuyor · OWNER_MISMATCH: yazılan müvekkil kaydınkinden farklı.
 */
export type LedgerSourceIssue = 'MISSING_RECORD' | 'UNVERIFIABLE_TEXT' | 'NO_RECORD_ID' | 'RECORD_MISMATCH' | 'OWNER_MISMATCH';
const SOURCE_ISSUE_LABELS: Record<LedgerSourceIssue, string> = {
  MISSING_RECORD: 'gösterdiği masraf ya da dağıtım kaydı bu dosyada bulunmayan hareket',
  UNVERIFIABLE_TEXT: 'kaynağı elle ya da bozuk yazılmış, doğrulanamayan hareket',
  NO_RECORD_ID: 'hangi kayda dayandığı yazılmamış hareket',
  RECORD_MISMATCH: 'gösterdiği kayıtla tutarı ya da yönü uyuşmayan hareket',
  OWNER_MISMATCH: 'yazılı müvekkili gösterdiği kayıtla uyuşmayan hareket',
};
/** Belgeli atamanın ret nedeni (S9-22); ekstrenin durma nedeniyle aynı ad kullanılır. Caller: BalanceLedgerOwnerService (liste, önizleme, talep, onay). */
export const ledgerAssignRefusal = (issue: LedgerSourceIssue): string => (issue === 'OWNER_MISMATCH'
  ? 'Bu hareketin gösterdiği kayıt başka bir müvekkile ait; hareket yalnız kaydın müvekkiline yazılabilir.'
  : `Bu hareketin kaynağı doğrulanamadı (${SOURCE_ISSUE_LABELS[issue]}); elle atanamaz.`);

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
 * Callers: loadCaseOwnership.
 */
export function parseLedgerSourceRef(row: LedgerOwnershipRow): LedgerSourceRef | null {
  if (row.postingKey?.startsWith('advance-credit|') || row.postingKey?.startsWith('advance-debit|')) return null;
  const match = /^(expense_payment|expense_request|disposition_line):([^:]+)(:reversal)?$/.exec(row.source ?? '');
  if (!match) return null;
  const [, prefix, id, reversal] = match;
  if (row.sourceId !== null && row.sourceId !== id) return null; // iki bağ çelişiyor
  if (reversal ? prefix !== 'expense_payment' || row.type !== 'DEBIT' : row.type !== 'CREDIT') return null;
  return { kind: SOURCE_KINDS[prefix as keyof typeof SOURCE_KINDS], id };
}

/** Ret metni öteki müvekkilin adını, kalemini, tutarını ya da kayıt sayısını taşımaz. */
export function statementOwnershipUndetermined(sources: readonly ClientStatementCurrencySource[], issues: readonly LedgerSourceIssue[] = []): ConflictException {
  const where = sources.map((source) => CLIENT_STATEMENT_SOURCE_LABELS[source]).join(', ');
  return new ConflictException({
    code: CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED_CODE,
    message:
      'Ekstre oluşturulamadı: müvekkilin dosyayla bağı yok ya da dosyada başka müvekkilin ilişkisi veya kaydı silinmiş ya da kaynağı ' +
      'çelişen bir hareket var; ekstre bakiyesini etkileyen kayıtlar arasında hangi müvekkile ait olduğu belirlenemeyen hareket bulunuyor — ' +
      `${where}. Bu hareketler müvekkiller arasında paylaştırılmaz ve ` +
      'yok sayılarak kesin bakiye yazılmaz; hiçbir ekstre kaydı oluşturulmadı.' +
      (issues.length > 0 ? ` Dosyanın masraf avansı hareketlerinde düzeltilmesi gereken: ${issues.map((issue) => SOURCE_ISSUE_LABELS[issue]).join('; ')}.` : ''),
    sources: [...sources],
  });
}

/**
 * S11 (talimat tercihi 26.12.2026, kesin onay ayrıca alınacak): dosyayla bağı ve bu dosyada hiçbir hareketi olmayan müvekkile ekstre
 * üretilmez. Ret metni dosyanın müvekkilini ya da hareketlerini anlatmaz.
 */
export const CLIENT_STATEMENT_NO_CASE_RELATION_CODE = 'CLIENT_STATEMENT_NO_CASE_RELATION' as const;
export function statementNoCaseRelation(): ConflictException {
  return new ConflictException({
    code: CLIENT_STATEMENT_NO_CASE_RELATION_CODE,
    message:
      'Ekstre oluşturulamadı: seçilen müvekkilin bu dosyayla bağı ve bu dosyada hareketi yok. Doğru müvekkili seçin ya da müvekkili ' +
      'dosyaya ekleyin; hiçbir ekstre kaydı oluşturulmadı.',
  });
}

/** Defter satırının sahip durumu: kayıttan türeyen, kaydedilmiş (yazımda ya da belgeyle), belirsiz, kaynağı doğrulanamayan. */
export type LedgerOwnerState = 'DERIVED' | 'RECORDED' | 'UNDETERMINED' | 'SOURCE_UNVERIFIED';
export interface LedgerOwner {
  readonly id: string;
  readonly state: LedgerOwnerState;
  readonly clientId: string | null;
}

/** Ortak dosyada bir müvekkilin yeni gider için kullanabileceği avans (karar 20). Ekstre bakiyesi değildir. */
export interface ClientAdvance {
  /**
   * Müvekkilin satırlarının işaretli toplamı − dağıtımın avans mahsubu + mahsubun belgeyle ayrılmış serbest kısmı − sahibi belirsiz net eksik. Başka müvekkile ait olduğu bilinen
   * açık ve dosya toplamı bu tutara girmez (owner kararı 27.12.2026, soru 11-B).
   * null: sayılan satırlardan birinin para birimi avans hesabından farklı; farklı para birimleri toplanmaz.
   */
  readonly spendable: Prisma.Decimal | null;
  /** Müvekkilin kendi satırları (mahsup hariç) eksi mi? Eksi `spendable` yalnız belirsiz satırlardan da doğabilir. */
  readonly ownNegative: boolean;
  /** Müvekkilin henüz ayrılmamış (incelemedeki), toplama girmeyen dağıtım mahsubu var mı (soru 12-A)? */
  readonly hasDispositionOffset: boolean;
  /** Sahibi belgeyle belirlenebilen / kaynağı doğrulanamadığı için belirlenemeyen satır var mı? */
  readonly hasAssignable: boolean;
  readonly hasUnverifiable: boolean;
  /** Belirsiz satırların net eksiği bu tutardan düşüldü mü? */
  readonly reducedByUnassigned: boolean;
  /** Dosyanın avans bakiyesi kayıtlı hareketlerin toplamından düşük mü? Farkın sahibi bilinmez; belirsiz eksiğe katılır. */
  readonly hasUnexplainedDeficit: boolean;
  /** Düşülen net eksik (artı sayı); sahibi belirlenene kadar her müvekkilden ayrılır. */
  readonly unassignedShortfall: Prisma.Decimal;
}

/** Dosyanın avans hesabı (`CaseBalance`): tutar ve para birimi. Satırlardan ÖNCE ya da aynı kilit altında okunmalıdır. */
export interface AdvanceAccount {
  readonly balance: Prisma.Decimal;
  readonly currency: string;
}

export interface OffsetSplit {
  readonly closedAmount: Prisma.Decimal;
  readonly freeAmount: Prisma.Decimal;
}

export interface CaseOwnership {
  /** Dosyaya bugün bağlı müvekkiller: `Case.clientId` ∪ `CaseClient` (rol ayrımı yok; K5-A). */
  readonly linkedClientIds: ReadonlySet<string>;
  /** Dosyada adıyla kayıtlı izi olan müvekkiller (bağlılar dahil); bağlı olmayan, dosyadan ayrılmış müvekkildir (R06b S9). */
  readonly namedClientIds: ReadonlySet<string>;
  readonly ledger: readonly LedgerOwner[];
  /** Kaynağı silinmiş / çelişen satır var mı (K7)? Dosya ekstresini durdurur; ikinci müvekkil izi sayılmaz. */
  readonly hasBrokenSource: boolean;
  /** Alacaklısı yazılmamış eski avans mahsupları: sahibi kayıttan türemez, ayrı incelenir (R06b S13). */
  readonly unattributedOffsetIds: ReadonlySet<string>;
  /** Dağıtımın avans mahsubu satırları: ayrılmadıkça harcanabilir sayılmaz, "incelemede" gösterilir (S7). */
  readonly dispositionOffsetIds: ReadonlySet<string>;
  /** Belgeyle ayrılmış mahsuplar (soru 12-A): borç kapatan ve serbest kısım. */
  readonly offsetSplits: ReadonlyMap<string, OffsetSplit>;
  /** Tahsilatı iptal edilmiş dağıtımın mahsupları: ayrılamaz; daha önce ayrılmışsa serbest kısmı kullanılamaz. */
  readonly voidedOffsetIds: ReadonlySet<string>;
  /** İptal edilmiş dağıtımdan gelip hesap bakiyesinde duran serbest tutar; tek müvekkilli dosyanın sınırından düşülür. */
  readonly voidedFreeTotal: Prisma.Decimal;
  /** S10 — kaynağı doğrulanamayan ve bu müvekkilin bakiyesini etkileyen satırların nedenleri (sıralı). Yalnız dosya ekstresi okur; `state` değişmez. */
  unverifiedSources(clientId: string): LedgerSourceIssue[];
  /**
   * S9 (22) — satır `clientId` müvekkiline yazılırsa ekstreyi durduracak neden; yoksa null. `clientId` verilmezse kime yazılırsa yazılsın
   * süren neden. Caller: BalanceLedgerOwnerService (liste, önizleme, talep, onay).
   */
  assignmentIssue(ledgerId: string, clientId?: string): LedgerSourceIssue | null;
  /** Bu müvekkili dosyada adlandıran bir bağ ya da kayıt var mı? */
  namesClient(clientId: string): boolean;
  /** Bu müvekkilden başkasının izi var mı (adı bilinen ya da artık bulunamayan)? */
  hasOtherClient(clientId: string): boolean;
  /** Bu müvekkilin bakiyesinde sahibi belirlenemeyen kaynaklar (sıralı). */
  undeterminedSources(clientId: string): ClientStatementCurrencySource[];
  /**
   * Müvekkilin harcanabilir avansı; yalnız çağrılınca hesaplanır. `change`: satırın sahibi değişseydi ya da müvekkile yeni bir satır
   * eklenseydi tutar ne olurdu (kayıt yazmaz).
   * Callers: advanceLimits() → avans yeterliliği ve sahip listesi; ownerChangeImpact(), addedMovementImpact() → düzeltmelerin etkisi.
   */
  clientAdvance(clientId: string, account: AdvanceAccount, change?: AdvanceChange): ClientAdvance;
  /**
   * Hesap bakiyesi − kayıtlı hareketlerin toplamı (mahsubun yalnız ayrılmış serbest kısmı bakiyededir). Eksi fark her müvekkilin sınırından düşülür; artı
   * fark kimsenin avansına girmez. null: bir satırın para birimi hesaptan farklı, toplam kurulamaz. Caller: AdvanceCorrectionService.
   */
  balanceDifference(account: AdvanceAccount): Prisma.Decimal | null;
}

/** Varsayım: var olan satırın sahibi değişir ya da müvekkile işaretli tutarla yeni satır eklenir. */
export type AdvanceChange = { readonly ledgerId: string; readonly clientId: string } | { readonly added: Prisma.Decimal; readonly clientId: string };

const SOURCE_KINDS = { expense_payment: 'EXPENSE_PAYMENT', expense_request: 'EXPENSE_REQUEST', disposition_line: 'DISPOSITION_LINE' } as const;
const SYSTEM_SOURCE = /^(expense_payment|expense_request|disposition_line)(?::([^:]*)|$)/;

/** Kaynak metni ödeme, masraf talebi ya da dağıtım satırı kaydını mı gösteriyor? Callers: namesSystemRecord, CaseBalanceService.validateDirectInput. */
export const isSystemRecordSource = (source: string | null | undefined): boolean => SYSTEM_SOURCE.test(source ?? '');

/** Sistem öneki taşıyan ama bağı tanınmayan / çelişen satır: elle yazılmış sayılmaz, belgeyle de sahiplendirilmez (K7). */
const namesSystemRecord = (row: LedgerOwnershipRow) => !row.postingKey?.startsWith('advance-') && isSystemRecordSource(row.source);

/**
 * Dağıtımın avans mahsubu: kesinleşirken `CaseBalance.balance` tutarını artırmaz ve harcanabilir sayılmaz; yalnız belgeyle ayrılan serbest
 * kısmı bakiyeye ve avansa girer (`AdvanceOffsetSplit`, soru 12-A). Sahip durumundan
 * değil kaynağından tanınır: alacaklısı yazılmamış mahsup belgeyle atanınca `RECORDED` olur. Yalnız artı CREDIT satır dışlanır.
 */
const isDispositionOffset = (row: LedgerOwnershipRow, amount: Prisma.Decimal) =>
  row.type === 'CREDIT' && amount.gt(0) && namesSystemRecord(row) && SYSTEM_SOURCE.exec(row.source ?? '')?.[1] === 'disposition_line';

/** Biçimi tanınmayan (`parseLedgerSourceRef` = null) sistem satırının yine de gösterdiği kayıt; kimlik taşımıyorsa null. */
function claimedSource(row: LedgerOwnershipRow): (LedgerSourceRef & { readonly conflicting: boolean }) | null {
  const match = namesSystemRecord(row) ? SYSTEM_SOURCE.exec(row.source ?? '') : null;
  const prefixed = SYSTEM_SOURCE.exec(row.sourceId ?? '');
  const pointed = prefixed ? prefixed[2] : row.sourceId; // kimlik `sourceId` içinde önekiyle de yazılmış olabilir
  const id = match?.[2] || pointed;
  if (!match || !id) return null;
  return {
    kind: SOURCE_KINDS[match[1] as keyof typeof SOURCE_KINDS],
    id,
    conflicting: !!pointed && pointed !== id,
  };
}

const squash = (value: string | null) => (value ?? '').replace(/\s+/g, '').toLowerCase();
/** Sistem adı mı, bozuk yazılmış (harf, boşluk, ayraç) olanı dahil? */
const looksLikeSystemSource = (value: string | null) => /^(expense[^a-z0-9]?(payment|request)|disposition[^a-z0-9]?line)(?![a-z])/.test(squash(value));

type SourceTarget = { readonly issue: LedgerSourceIssue } | { readonly kinds: readonly LedgerSourceRef['kind'][]; readonly id: string; readonly reversal: boolean };

/**
 * Bağı tanınmayan satırın (elle yazılmış, eski biçim, sistem öneki) gösterdiği kayıt ya da neden gösteremediği; kayıt iddiası yoksa null.
 * Serbest metin `source` tek başına iddia değildir; dolu `sourceId`, kaynağın adı ne olursa olsun doğrulanması gereken bir iddiadır.
 * İstisna: ödeme / talep / dağıtım kaydına değil kendi anahtarına bakan gerçekleşen masraf ve işlem gideri (yalnız borç).
 */
function statementSourceTarget(row: LedgerOwnershipRow): SourceTarget | null {
  const exact = SYSTEM_SOURCE.exec(row.source ?? '');
  const pointed = SYSTEM_SOURCE.exec(row.sourceId ?? '');
  if ((!exact && looksLikeSystemSource(row.source)) || (!pointed && looksLikeSystemSource(row.sourceId))) return { issue: 'UNVERIFIABLE_TEXT' };
  const named = exact ?? pointed;
  const pointedId = pointed ? pointed[2] : row.sourceId?.trim();
  if (!named) {
    const ownKey = row.type === 'DEBIT' && (row.source === `expense_actual:${pointedId}` || !!row.source?.startsWith('operation:'));
    return !pointedId || ownKey ? null
      : { kinds: ['EXPENSE_PAYMENT', 'EXPENSE_REQUEST', 'DISPOSITION_LINE'], id: pointedId, reversal: false };
  }
  const id = exact?.[2] || pointedId;
  if (!id) return { issue: 'NO_RECORD_ID' };
  if (pointedId && pointedId !== id) return { issue: 'RECORD_MISMATCH' };
  return { kinds: [SOURCE_KINDS[named[1] as keyof typeof SOURCE_KINDS]], id, reversal: /:reversal$/.test(row.source ?? '') };
}

/**
 * Doğrudan avans yazımı ekstrenin doğrulamak zorunda kalacağı bir kayıt mı iddia ediyor? Ekstreyle AYNI kural: kabul edilen satır ekstreyi
 * durdurmasın. Caller: CaseBalanceService.validateDirectInput.
 */
export const claimsUnverifiedRecord = (type: 'CREDIT' | 'DEBIT', source: string, sourceId: string | undefined): boolean =>
  statementSourceTarget({ id: '', type, source, sourceId: sourceId ?? null, postingKey: null }) !== null;

/**
 * Dosyanın müvekkilleri ve avans defteri satırlarının sahipleri (yalnız okur; dosya yoksa null). Ekstre, avans yazımı, belgeli atama
 * ve etkilenen ekstre listesi AYNI çözümü kullanır.
 *
 * Müvekkil izi: dosyanın müvekkili (`Case.clientId`), herhangi bir rolle dosya bağı, masraf talebi (iptal dahil), alacaklı bağı artık
 * dosyada bulunmayan dağıtım satırı / müvekkile ödeme (dosyadan ayrılmış müvekkil), sahip kaydı ya da sistem bağı kaydı bulunamayan
 * defter satırı (müvekkili silinmiş ödeme / talep). Müvekkil adlandırmayan satır iz DEĞİLDİR: sahibi kaydedilmemiş elle avans,
 * gerçekleşen masraf, tanınmayan eski biçim ve alacaklısı yazılmamış avans mahsubu tek müvekkilli dosyada bakiyeye girmeyi sürdürür.
 * Kayıttan türeyen sahip, sahip kaydından (`BalanceLedgerOwner`, en yüksek sürüm) önce gelir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - resolveCaseStatementLedgerIds() → dosya ekstresi (dönem sonuna kadar)
 * - ClientStatementService → toplam tahakkuk faizinin gösterilebileceği dosyalar (K1-B)
 * - sharedInterestCheck() → etkilenen eski ekstreler ve aylık teslim kapısı (K3-A)
 * - balance-ledger-owner: resolveWriteOwner() → avans yazımı; BalanceLedgerOwnerService → liste ve belgeli atama
 * - CaseBalanceService.debit() / postExpenseActual() → sahip ve müvekkil bazlı yeterlilik (karar 20)
 * </remarks>
 */
export async function loadCaseOwnership(
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; caseBalanceId: string | null; until?: Date },
): Promise<CaseOwnership | null> {
  const { tenantId, caseId, caseBalanceId, until } = scope;
  const file = await db.case.findFirst({
    where: { id: caseId, tenantId },
    select: {
      clientId: true,
      // Müvekkiller bu sırayla listelenir (dekont ekranı): satırın veritabanındaki yerine bağlı kalmaz
      caseClients: { select: { id: true, clientId: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      expenseRequests: { where: { tenantId }, select: { clientId: true }, distinct: ['clientId'], orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
    },
  });
  if (!file) return null;
  const clientByLink = new Map(file.caseClients.map((link) => [link.id, link.clientId]));
  const linkedClientIds = new Set(file.caseClients.map((link) => link.clientId));
  if (file.clientId) linkedClientIds.add(file.clientId);
  const named = new Set<string>([...linkedClientIds, ...file.expenseRequests.map((request) => request.clientId)]);
  let unknownClient = false;

  // Etkin alacaklı: satırınki; tek alacaklılı dağıtımda satır boşsa dağıtımınki (iade doğrulamasıyla aynı türetme).
  type BeneficiaryLine = { caseClientId: string | null; disposition: { beneficiaryScope: string; caseClientId: string | null } };
  const parentLink = (line: BeneficiaryLine) => (line.disposition.beneficiaryScope === 'SINGLE_CASE_CLIENT' ? line.disposition.caseClientId : null);
  const effectiveLink = (line: BeneficiaryLine) => {
    const parent = parentLink(line);
    if (line.caseClientId && parent && line.caseClientId !== parent) return null;
    return line.caseClientId ?? parent;
  };
  /** Satırın ya da dağıtımının adlandırdığı alacaklılar (dosyada artık bulunmayan bağ dahil). */
  const linksOf = (line: BeneficiaryLine) => [line.caseClientId, parentLink(line)].filter((link): link is string => !!link);
  const nameLinks = (line: BeneficiaryLine) => {
    for (const link of linksOf(line)) {
      const client = clientByLink.get(link);
      if (client) named.add(client);
      else unknownClient = true;
    }
  };
  const dispositionSelect = { select: { beneficiaryScope: true, caseClientId: true } } as const;
  const lines = await db.collectionDispositionLine.findMany({
    where: {
      type: { in: [...BALANCE_LINE_TYPES] },
      disposition: { tenantId, caseId, status: 'POSTED', manualReversalRequiredAt: null, ...(until ? { postedAt: { lte: until } } : {}) },
    },
    select: { caseClientId: true, disposition: dispositionSelect },
  });
  lines.forEach(nameLinks);
  const payouts = await db.clientPayout.findMany({
    where: { tenantId, caseId, status: 'RECORDED', ...(until ? { paidAt: { lte: until } } : {}) },
    select: { caseClientId: true },
    distinct: ['caseClientId'],
  });
  const orphanPayout = payouts.some((payout) => !clientByLink.has(payout.caseClientId));
  if (orphanPayout) unknownClient = true;
  const rows = caseBalanceId
    ? await db.balanceLedger.findMany({
        where: { tenantId, caseBalanceId, ...(until ? { createdAt: { lte: until } } : {}) },
        select: {
          id: true, type: true, source: true, sourceId: true, postingKey: true, amount: true, currency: true,
          owners: { orderBy: { version: 'desc' }, take: 1, select: { clientId: true } },
          offsetSplit: { select: { closedAmount: true, freeAmount: true } },
        },
      })
    : [];
  const refs = rows.map((row) => {
    const ref = parseLedgerSourceRef(row);
    return { row, ref, claimed: ref ? null : claimedSource(row), target: ref ? null : statementSourceTarget(row) };
  });
  const idsOf = (...kinds: LedgerSourceRef['kind'][]) =>
    [...new Set(refs.flatMap(({ ref, claimed, target }) => [
      ...[ref ?? claimed].flatMap((source) => (source && kinds.includes(source.kind) ? [source.id] : [])),
      ...(target && 'id' in target && target.kinds.some((kind) => kinds.includes(kind)) ? [target.id] : []),
    ]))];

  // Gösterilen kayıt aynı büroda ve AYNI dosyada olmalıdır; değilse bağ kanıt sayılmaz.
  const paymentIds = idsOf('EXPENSE_PAYMENT');
  const payments = paymentIds.length === 0 ? [] : await db.expensePayment.findMany({
    where: { id: { in: paymentIds }, expenseRequest: { tenantId, caseId } },
    select: {
      id: true, amount: true, expenseRequest: { select: { clientId: true, currency: true } },
      reversals: { where: completedExpensePaymentReversalWhere(tenantId), select: { amount: true } },
    },
  });
  const requestIds = idsOf('EXPENSE_PAYMENT', 'EXPENSE_REQUEST');
  const requests = requestIds.length === 0 ? [] : await db.expenseRequest.findMany({
    where: { id: { in: requestIds }, tenantId, caseId },
    select: { id: true, clientId: true, totalAmount: true, currency: true, payments: { select: { id: true, amount: true } } },
  });
  const lineIds = idsOf('DISPOSITION_LINE');
  const offsetLines = lineIds.length === 0 ? [] : await db.collectionDispositionLine.findMany({
    where: { id: { in: lineIds }, disposition: { tenantId, caseId } },
    select: { id: true, amount: true, caseClientId: true, disposition: { select: { ...dispositionSelect.select, currency: true, manualReversalRequiredAt: true } } },
  });
  const clientByPayment = new Map(payments.map((payment) => [payment.id, payment.expenseRequest.clientId]));
  const clientByRequest = new Map(requests.map((request) => [request.id, request.clientId]));
  const lineById = new Map(offsetLines.map((line) => [line.id, line]));

  /** Gösterilen ödeme / talep kaydının müvekkili; kayıt yoksa undefined. */
  const requestOwner = (source: LedgerSourceRef) => (source.kind === 'EXPENSE_PAYMENT' ? clientByPayment.get(source.id) : undefined) ?? clientByRequest.get(source.id);
  const sourceExists = (source: LedgerSourceRef) => (source.kind === 'DISPOSITION_LINE' ? lineById.has(source.id) : requestOwner(source) !== undefined);
  let hasBrokenSource = false;
  const unattributedOffsetIds = new Set<string>();

  const ledger = refs.map(({ row, ref, claimed }): LedgerOwner => {
    const recorded = row.owners?.[0]?.clientId ?? null;
    const fromRecord = (): LedgerOwner => {
      if (recorded) named.add(recorded);
      return { id: row.id, state: recorded ? 'RECORDED' : 'UNDETERMINED', clientId: recorded };
    };
    if (claimed && (claimed.conflicting || !sourceExists(claimed))) {
      if (recorded) named.add(recorded);
      hasBrokenSource = true;
      return { id: row.id, state: 'SOURCE_UNVERIFIED', clientId: null };
    }
    if (!ref) return recorded || !namesSystemRecord(row) ? fromRecord() : { id: row.id, state: 'SOURCE_UNVERIFIED', clientId: null };
    let owner: string | undefined;
    if (ref.kind === 'DISPOSITION_LINE') {
      const line = lineById.get(ref.id);
      if (line) nameLinks(line);
      else unknownClient = true;
      if (line && linksOf(line).length === 0) { // alacaklısı yazılmamış mahsup: kimseyi adlandırmaz
        unattributedOffsetIds.add(row.id);
        return fromRecord();
      }
      owner = line && clientByLink.get(effectiveLink(line) ?? '');
    } else {
      owner = requestOwner(ref);
      if (owner) named.add(owner);
      else unknownClient = true;
    }
    return { id: row.id, state: owner ? 'DERIVED' : 'SOURCE_UNVERIFIED', clientId: owner ?? null };
  });

  let offsetIds: Set<string> | undefined;
  const offsetSplits = new Map(rows.flatMap((row) => (row.offsetSplit ? [[row.id, row.offsetSplit] as const] : [])));
  const voidedOffsetIds = new Set(refs.flatMap(({ row, ref }) => (ref?.kind === 'DISPOSITION_LINE' && lineById.get(ref.id)?.disposition.manualReversalRequiredAt ? [row.id] : [])));
  /** Mahsubun hesap bakiyesine eklenmiş serbest kısmı. */
  const freeOf = (row: { id: string }) => offsetSplits.get(row.id)?.freeAmount ?? new Prisma.Decimal(0);
  // S10: satırın gösterdiği tek kayıt. Eski biçim ödeme kredisi talep numarası taşıyabilir; talebin tek ödemesi varsa o ödemedir.
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  const requestById = new Map(requests.map((request) => [request.id, request]));
  const recordOf = (target: Exclude<SourceTarget, { issue: LedgerSourceIssue }>, credit: boolean) => {
    for (const kind of target.kinds) {
      if (kind === 'DISPOSITION_LINE') {
        const line = lineById.get(target.id);
        if (line) return { key: `L:${line.id}`, owner: clientByLink.get(effectiveLink(line) ?? ''), currency: line.disposition.currency, amounts: credit ? [line.amount] : [] };
        continue;
      }
      const request = requestById.get(target.id);
      if (kind === 'EXPENSE_REQUEST') {
        if (request) return { key: `R:${request.id}`, owner: request.clientId, currency: request.currency, amounts: credit ? [request.totalAmount] : [] };
        continue;
      }
      const payment = paymentById.get(target.id);
      if (payment) {
        return { key: `P:${payment.id}`, owner: payment.expenseRequest.clientId, currency: payment.expenseRequest.currency, amounts: credit ? [payment.amount] : payment.reversals.map((reversal) => reversal.amount) };
      }
      const only = request && target.kinds.length === 1 && request.payments.length === 1 ? request.payments[0] : null;
      if (request && target.kinds.length === 1) return { key: only ? `P:${only.id}` : `R:${request.id}`, owner: request.clientId, currency: request.currency, amounts: credit && only ? [only.amount] : [] };
    }
    return null;
  };
  const checked = refs.map(({ row, ref, target }, index) => {
    const amount = new Prisma.Decimal(row.amount ?? 0);
    const credit = row.type === 'CREDIT';
    const source = ref ? { kinds: [ref.kind], id: ref.id, reversal: !credit } : target;
    const record = source && 'id' in source ? recordOf(source, credit) : null;
    const recorded = row.owners?.[0]?.clientId ?? null;
    const key = record && `${record.key}|${credit ? 'CREDIT' : row.type}`;
    let issue: LedgerSourceIssue | null = null; // satırın sahibinden bağımsız neden
    if (target && 'issue' in target) issue = target.issue;
    else if (target && !record) issue = target.kinds.length === 1 ? 'MISSING_RECORD' : 'UNVERIFIABLE_TEXT';
    else if (target && record && !(
      record.owner && row.currency === record.currency && record.amounts.length === 1 && amount.abs().equals(record.amounts[0]) &&
      (credit ? amount.gt(0) && !target.reversal : row.type === 'DEBIT' && amount.lt(0))
    )) issue = 'RECORD_MISMATCH';
    const owners = [recorded, record?.owner ?? null, ledger[index].clientId].filter((client): client is string => !!client);
    return { key, issue, owners, recorded, recordOwner: record?.owner, recognised: !!ref };
  });
  const ownerMismatch = (recordOwner: string | undefined, owner: string | null) => (recordOwner && owner && recordOwner !== owner ? 'OWNER_MISMATCH' as const : null);
  const unverified = checked.map((entry) => {
    // Aynı kaydı ikinci kez sayan, biçimi tanınmayan satır da doğrulanmış değildir.
    const sourceIssue = entry.issue ?? (!entry.recognised && entry.key && checked.filter((other) => other.key === entry.key).length > 1 ? 'RECORD_MISMATCH' as const : null);
    return { ...entry, sourceIssue, issue: ownerMismatch(entry.recordOwner, entry.recorded) ?? sourceIssue };
  });
  const checkedById = new Map(rows.map((row, index) => [row.id, unverified[index]]));

  return {
    linkedClientIds,
    namedClientIds: named,
    ledger,
    hasBrokenSource,
    unattributedOffsetIds,
    offsetSplits,
    voidedOffsetIds,
    voidedFreeTotal: rows.reduce((sum, row) => (voidedOffsetIds.has(row.id) ? sum.plus(freeOf(row)) : sum), new Prisma.Decimal(0)),
    /** Yalnız gösterim okur; ekstrenin sahiplik çözümü tutara bakmaz. İlk okunuşta bir kez ayıklanır (satır başına sorulur). */
    get dispositionOffsetIds() {
      return offsetIds ??= new Set(rows.filter((row) => isDispositionOffset(row, new Prisma.Decimal(row.amount))).map((row) => row.id));
    },
    unverifiedSources: (clientId) => [...new Set(unverified.flatMap(({ issue, owners }) =>
      (issue && (owners.length === 0 || owners.includes(clientId)) ? [issue] : [])))].sort(),
    assignmentIssue: (ledgerId, clientId) => {
      const entry = checkedById.get(ledgerId);
      return entry ? entry.sourceIssue ?? ownerMismatch(entry.recordOwner, clientId ?? null) : null;
    },
    namesClient: (clientId) => named.has(clientId),
    hasOtherClient: (clientId) => unknownClient || [...named].some((client) => client !== clientId),
    undeterminedSources: (clientId) => {
      const sources = new Set<ClientStatementCurrencySource>();
      if (orphanPayout) sources.add('ClientPayout');
      if (lines.some((line) => {
        const link = effectiveLink(line);
        const owner = link ? clientByLink.get(link) : undefined;
        // Alacaklısı satırda yazılı olmayan pay ekstreye okunmaz: bu müvekkilinse sessizce eksik bakiye doğardı.
        return !owner || (owner === clientId && !line.caseClientId);
      })) sources.add('CollectionDisposition');
      if (ledger.some((row) => !row.clientId)) sources.add('BalanceLedger');
      return [...sources].sort();
    },
    clientAdvance: (clientId, account, change) => {
      const reassigned = change && 'ledgerId' in change ? change : undefined;
      const added = change && 'added' in change ? change : undefined;
      const zero = new Prisma.Decimal(0);
      let own = added?.clientId === clientId ? added.added : zero, unassigned = zero, recorded = added?.added ?? zero;
      let sameCurrency = true, hasDispositionOffset = false, hasAssignable = false, hasUnverifiable = false;
      rows.forEach((row, index) => {
        const now = ledger[index]; // `ledger` satırlarla aynı sıradadır
        const owner = reassigned?.ledgerId === row.id ? { ...now, clientId: reassigned.clientId } : now;
        const amount = new Prisma.Decimal(row.amount);
        const offset = isDispositionOffset(row, amount);
        const free = offset ? freeOf(row) : zero;
        recorded = recorded.plus(offset ? free : amount); // hesap bakiyesi de satırları yazıldıkları, mahsubu serbest tutarıyla toplar
        if (owner.clientId && owner.clientId !== clientId) return;
        if (offset) {
          const usable = offsetSplits.has(row.id) && !voidedOffsetIds.has(row.id);
          if (owner.clientId) {
            if (usable) own = own.plus(free);
            else hasDispositionOffset = true;
          }
          return;
        }
        if (row.currency !== account.currency) sameCurrency = false;
        if (owner.clientId) own = own.plus(amount);
        else {
          unassigned = unassigned.plus(amount);
          if (owner.state === 'UNDETERMINED' && !unverified[index].sourceIssue) hasAssignable = true;
          else hasUnverifiable = true;
        }
      });
      // Belirsiz net artı kimsenin avansına girmez; net eksi, sahibi belirlenene kadar her müvekkilden düşülür (sahip atanmaz).
      // Bakiye satırların toplamından düşükse fark da sahibi belirsiz eksiktir; yüksekse fazlası hiçbir eksiği kapatmaz.
      const unexplained = Prisma.Decimal.min(new Prisma.Decimal(account.balance).minus(recorded), zero);
      const shortfall = Prisma.Decimal.min(unassigned.plus(unexplained), zero);
      return {
        spendable: sameCurrency ? own.plus(shortfall) : null,
        ownNegative: own.lt(0),
        hasDispositionOffset, hasAssignable, hasUnverifiable, reducedByUnassigned: shortfall.lt(0), hasUnexplainedDeficit: shortfall.lt(0) && unexplained.lt(0), unassignedShortfall: shortfall.neg(),
      };
    },
    balanceDifference: (account) => {
      let rest = new Prisma.Decimal(account.balance);
      for (const row of rows) {
        const offset = isDispositionOffset(row, new Prisma.Decimal(row.amount));
        if (!offset && row.currency !== account.currency) return null;
        rest = rest.minus(offset ? freeOf(row) : row.amount);
      }
      return rest;
    },
  };
}

/**
 * Dosyanın belgeli sahip atamaları ile dosya ekstresi yazımını sıraya koyar (işlem sonuna kadar) ve kilit ALTINDAKİ veritabanı
 * saatini döner; iki tarafın `createdAt` damgası bu saatten yazılır. İşlemin İLK mali kilidi olarak alınır (onay kararı ondan önce
 * yalnız kendi talep satırını ve onaylayanın paylaşımlı satır kilidini tutar): avans / masraf / tahsilat
 * yolları bu anahtarı almaz, dolayısıyla bekleme döngüsü kurulamaz. Belgeli atama bundan SONRA dosyanın avans kilidini alır
 * (`lockCaseAdvance`); avans kilidini tutan hiçbir yol bu anahtarı istememelidir.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementService.writeStatement() → dosya ekstresi üretimi / yenilemesi
 * - BalanceLedgerOwnerService → belgeli atama / düzeltmenin talebi ve onayı
 * </remarks>
 */
export async function lockCaseOwnership(tx: Prisma.TransactionClient, tenantId: string, caseId: string): Promise<Date> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`balance-ledger-owner-case|${tenantId}|${caseId}`}, 0))`;
  return (await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now;
}

/** Müvekkilin bu dosyada dönem dışında kalan bir hareketi var mı? Caller: resolveCaseStatementLedgerIds (dosyaya bağlı olmayan müvekkil). */
async function hasMovementInCase(db: Prisma.TransactionClient, scope: { tenantId: string; caseId: string; clientId: string; caseBalanceId: string | null }): Promise<boolean> {
  const { tenantId, caseId, clientId, caseBalanceId } = scope;
  const offset = await db.clientOffset.findFirst({ where: { tenantId, clientId, OR: [{ payableCaseId: caseId }, { expenseCaseId: caseId }] }, select: { id: true } });
  return offset !== null || (await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId }))?.namesClient(clientId) === true;
}

/**
 * Dosya ekstresine girebilecek avans defteri satırları: `null` = müvekkil dosyaya bağlı (`Case.clientId` ya da `CaseClient`) ve
 * dosyada başka müvekkil izi ya da kaynağı silinmiş / çelişen satır (K7) yok, bütün satırlar (davranış eskisi gibi);
 * liste = yalnız bu müvekkile bağlanan satırlar (dönem sonuna kadar). Bakiyeyi etkileyen bir hareketin sahibi belirlenemiyorsa 409 fırlatır. Yalnız okur; dosya denetimi çağırandadır.
 * S11: dosyayla bağı ve dönemi ne olursa olsun bu dosyada hareketi olmayan müvekkil de 409 alır; dosyadan ayrılmış ama hareketi olan almaz.
 *
 * <remarks>
 * Çağrıldığı yerler:
 * - ClientStatementService.collect() → create() / supersede() (dosya dalı) üretim öncesi; writeStatement() → yazımdan hemen önce
 * </remarks>
 */
export async function resolveCaseStatementLedgerIds(
  db: Prisma.TransactionClient,
  scope: { tenantId: string; caseId: string; clientId: string; caseBalanceId: string | null; periodEnd: Date },
): Promise<string[] | null> {
  const { tenantId, caseId, clientId, caseBalanceId, periodEnd } = scope;
  const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId, until: periodEnd });
  const unverified = ownership?.unverifiedSources(clientId) ?? [];
  if (unverified.length > 0) {
    throw statementOwnershipUndetermined([...new Set<ClientStatementCurrencySource>([...(ownership?.undeterminedSources(clientId) ?? []), 'BalanceLedger'])].sort(), unverified);
  }
  if (!ownership) return null;
  // İptal edilen tahsilatın avans mahsubu, dağıtımın öteki satırları gibi ekstreden çıkar (mizanda ters kaydı vardır)
  const live = ownership.ledger.filter((row) => !ownership.voidedOffsetIds.has(row.id));
  if (ownership.linkedClientIds.has(clientId) && !ownership.hasOtherClient(clientId) && !ownership.hasBrokenSource) {
    return live.length === ownership.ledger.length ? null : live.map((row) => row.id);
  }
  const undetermined = ownership.undeterminedSources(clientId);
  if (undetermined.length > 0) throw statementOwnershipUndetermined(undetermined);
  if (!ownership.namesClient(clientId) && !(await hasMovementInCase(db, scope))) throw statementNoCaseRelation();
  return live.filter((row) => row.clientId === clientId).map((row) => row.id);
}

/**
 * K1-B — dosya toplamı tahakkuk faizi yalnız müvekkil dosyanın TEK müvekkiliyse onun belgesine yazılır; ortak dosyada payı belirlenmiş
 * bir faiz değildir. Verilen dosyalardan gösterilebilecek olanları döner. Callers: ClientStatementService (dosya, genel, para birimi başına).
 */
export async function soleClientCaseIds(db: Prisma.TransactionClient, tenantId: string, clientId: string, caseIds: Iterable<string>): Promise<Set<string>> {
  const result = new Set<string>();
  for (const caseId of new Set(caseIds)) {
    const balance = await db.caseBalance.findFirst({ where: { tenantId, caseId }, select: { id: true } });
    const ownership = await loadCaseOwnership(db, { tenantId, caseId, caseBalanceId: balance?.id ?? null });
    if (ownership?.linkedClientIds.has(clientId) && !ownership.hasOtherClient(clientId)) result.add(caseId);
  }
  return result;
}
