import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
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
 * silinmiş / çelişen satır, sahibi kaydedilmiş olsa da, tek müvekkilli dosyada da ekstreyi durdurur.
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
export function statementOwnershipUndetermined(sources: readonly ClientStatementCurrencySource[]): ConflictException {
  const where = sources.map((source) => CLIENT_STATEMENT_SOURCE_LABELS[source]).join(', ');
  return new ConflictException({
    code: CLIENT_STATEMENT_OWNERSHIP_UNDETERMINED_CODE,
    message:
      'Ekstre oluşturulamadı: müvekkilin dosyayla bağı yok ya da dosyada başka müvekkilin ilişkisi veya kaydı silinmiş ya da kaynağı ' +
      'çelişen bir hareket var; ekstre bakiyesini etkileyen kayıtlar arasında hangi müvekkile ait olduğu belirlenemeyen hareket bulunuyor — ' +
      `${where}. Bu hareketler müvekkiller arasında paylaştırılmaz ve ` +
      'yok sayılarak kesin bakiye yazılmaz; hiçbir ekstre kaydı oluşturulmadı.',
    sources: [...sources],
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
   * Müvekkilin satırlarının işaretli toplamı − dağıtımın avans mahsubu − sahibi belirsiz satırların net eksiği.
   * null: sayılan satırlardan birinin para birimi avans hesabından farklı; farklı para birimleri toplanmaz.
   */
  readonly spendable: Prisma.Decimal | null;
  /** Müvekkilin kendi satırları (mahsup hariç) eksi mi? Eksi `spendable` yalnız belirsiz satırlardan da doğabilir. */
  readonly ownNegative: boolean;
  /** Müvekkilin, toplama girmeyen dağıtım mahsubu var mı (karar 68 yanıtsız)? */
  readonly hasDispositionOffset: boolean;
  /** Sahibi belgeyle belirlenebilen / kaynağı doğrulanamadığı için belirlenemeyen satır var mı? */
  readonly hasAssignable: boolean;
  readonly hasUnverifiable: boolean;
  /** Belirsiz satırların net eksiği bu tutardan düşüldü mü? */
  readonly reducedByUnassigned: boolean;
  /** Düşülen net eksik (artı sayı); sahibi belirlenene kadar her müvekkilden ayrılır. */
  readonly unassignedShortfall: Prisma.Decimal;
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
  /** Dağıtımın avans mahsubu satırları: harcanabilir sayılmaz, "incelemede" gösterilir (S7). */
  readonly dispositionOffsetIds: ReadonlySet<string>;
  /** Bu müvekkilden başkasının izi var mı (adı bilinen ya da artık bulunamayan)? */
  hasOtherClient(clientId: string): boolean;
  /** Bu müvekkilin bakiyesinde sahibi belirlenemeyen kaynaklar (sıralı). */
  undeterminedSources(clientId: string): ClientStatementCurrencySource[];
  /**
   * Müvekkilin harcanabilir avansı; yalnız çağrılınca hesaplanır. `reassigned`: satırın sahibi değişseydi tutar ne olurdu (kayıt yazmaz).
   * Callers: advanceLimits() → avans yeterliliği ve sahip listesi; ownerChangeImpact() → sahip düzeltmesinin etkisi.
   */
  clientAdvance(clientId: string, currency: string, reassigned?: { ledgerId: string; clientId: string }): ClientAdvance;
}

const SOURCE_KINDS = { expense_payment: 'EXPENSE_PAYMENT', expense_request: 'EXPENSE_REQUEST', disposition_line: 'DISPOSITION_LINE' } as const;
const SYSTEM_SOURCE = /^(expense_payment|expense_request|disposition_line)(?::([^:]*)|$)/;

/** Kaynak metni ödeme, masraf talebi ya da dağıtım satırı kaydını mı gösteriyor? Callers: namesSystemRecord, CaseBalanceService.validateDirectInput. */
export const isSystemRecordSource = (source: string | null | undefined): boolean => SYSTEM_SOURCE.test(source ?? '');

/** Sistem öneki taşıyan ama bağı tanınmayan / çelişen satır: elle yazılmış sayılmaz, belgeyle de sahiplendirilmez (K7). */
const namesSystemRecord = (row: LedgerOwnershipRow) => !row.postingKey?.startsWith('advance-') && isSystemRecordSource(row.source);

/**
 * Dağıtımın avans mahsubu: `CaseBalance.balance` tutarını artırmaz ve harcanabilir sayılmaz (karar 68 yanıtsız). Sahip durumundan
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
      caseClients: { select: { id: true, clientId: true } },
      expenseRequests: { where: { tenantId }, select: { clientId: true }, distinct: ['clientId'] },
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
        },
      })
    : [];
  const refs = rows.map((row) => {
    const ref = parseLedgerSourceRef(row);
    return { row, ref, claimed: ref ? null : claimedSource(row) };
  });
  const idsOf = (...kinds: LedgerSourceRef['kind'][]) =>
    [...new Set(refs.flatMap(({ ref, claimed }) => [ref ?? claimed].flatMap((source) => (source && kinds.includes(source.kind) ? [source.id] : []))))];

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
  return {
    linkedClientIds,
    namedClientIds: named,
    ledger,
    hasBrokenSource,
    unattributedOffsetIds,
    /** Yalnız gösterim okur; ekstrenin sahiplik çözümü tutara bakmaz. İlk okunuşta bir kez ayıklanır (satır başına sorulur). */
    get dispositionOffsetIds() {
      return offsetIds ??= new Set(rows.filter((row) => isDispositionOffset(row, new Prisma.Decimal(row.amount))).map((row) => row.id));
    },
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
    clientAdvance: (clientId, currency, reassigned) => {
      const zero = new Prisma.Decimal(0);
      let own = zero, unassigned = zero;
      let sameCurrency = true, hasDispositionOffset = false, hasAssignable = false, hasUnverifiable = false;
      rows.forEach((row, index) => {
        const now = ledger[index]; // `ledger` satırlarla aynı sıradadır
        const owner = reassigned?.ledgerId === row.id ? { ...now, clientId: reassigned.clientId } : now;
        if (owner.clientId && owner.clientId !== clientId) return;
        const amount = new Prisma.Decimal(row.amount);
        if (isDispositionOffset(row, amount)) {
          if (owner.clientId) hasDispositionOffset = true;
          return;
        }
        if (row.currency !== currency) sameCurrency = false;
        if (owner.clientId) own = own.plus(amount);
        else {
          unassigned = unassigned.plus(amount);
          if (owner.state === 'UNDETERMINED') hasAssignable = true;
          else hasUnverifiable = true;
        }
      });
      // Belirsiz net artı kimsenin avansına girmez; net eksi, sahibi belirlenene kadar her müvekkilden düşülür (sahip atanmaz).
      const shortfall = Prisma.Decimal.min(unassigned, zero);
      return {
        spendable: sameCurrency ? own.plus(shortfall) : null,
        ownNegative: own.lt(0),
        hasDispositionOffset, hasAssignable, hasUnverifiable, reducedByUnassigned: shortfall.lt(0), unassignedShortfall: shortfall.neg(),
      };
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

/**
 * Dosya ekstresine girebilecek avans defteri satırları: `null` = müvekkil dosyaya bağlı (`Case.clientId` ya da `CaseClient`) ve
 * dosyada başka müvekkil izi ya da kaynağı silinmiş / çelişen satır (K7) yok, bütün satırlar (davranış eskisi gibi);
 * liste = yalnız bu müvekkile bağlanan satırlar (dönem sonuna kadar). Bakiyeyi etkileyen bir hareketin sahibi belirlenemiyorsa 409 fırlatır. Yalnız okur; dosya denetimi çağırandadır.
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
  if (!ownership || (ownership.linkedClientIds.has(clientId) && !ownership.hasOtherClient(clientId) && !ownership.hasBrokenSource)) return null;
  const undetermined = ownership.undeterminedSources(clientId);
  if (undetermined.length > 0) throw statementOwnershipUndetermined(undetermined);
  return ownership.ledger.filter((row) => row.clientId === clientId).map((row) => row.id);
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
