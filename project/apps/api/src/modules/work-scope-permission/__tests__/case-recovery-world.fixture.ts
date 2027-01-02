import { inflateSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import AdmZip = require('adm-zip');
import { ClientFinanceWorld, Person } from './client-finance-world.fixture';

const D = (value: number) => new Prisma.Decimal(value);
/** Tahsilatın görünmesi gereken / gerekmeyen tek izi: kayıt kimliğiyle ya da saatle çakışmayan ayırt edici sözcük. */
export const RECOVERY_WORD = 'BORCLUODEDI';
/** Yanıtı tahsilattan bağımsız değişen uçlar: taramanın kendi çağrılarını sayar, dış servis taklididir ya da çağrı anını yazar. */
export const NOISE = /^\/api\/(metrics|error-logs(\/stats)?|audit\/logs|calc\/.*|uyap\/(stats|status)|exchange-rate|tebligat\/ptt-track\/:barcodeNo)$/;
export type RecoveryCase = { id: string; debtorId: string; caseDebtorId: string; ids: string[] };

/**
 * Soru 61 (A) — "tahsilatın VARLIĞI" ölçüsü: aynı dosyanın bütün okuma yanıtları tahsilattan önce ve sonra alınır. İzinsiz kişide tek
 * harf değişmemelidir; tutar aramasının göremediği sayı, sıra, durum, gün ve oran farkını da yakalar.
 */
export class CaseRecoveryWorld extends ClientFinanceWorld {
  /** Yalnız B'nin dosyası; A ile B'nin ortak dosyası; yalnız A'nın dosyası. */
  only!: RecoveryCase; shared!: RecoveryCase; own!: RecoveryCase;

  override async start() {
    await super.start();
    // TB'nin kaleminde faiz kararı verilmemiştir (mahsup bekletilir); ötekilerde faizsizdir (mahsup hemen işler): iki yol da ölçülür.
    this.only = await this.rich('TB', [this.b], 'UNKNOWN');
    this.shared = await this.rich('TAB', [this.a, this.b], 'NO_INTEREST');
    this.own = await this.rich('TA', [this.a], 'NO_INTEREST');
  }

  async rich(tag: string, clients: string[], interestAccrualStatus: 'UNKNOWN' | 'NO_INTEREST' | 'ACCRUES'): Promise<RecoveryCase> {
    const { db, tenantId, suffix } = this;
    const by = { tenantId, createdById: this.admin.userId };
    const office = await db.executionOffice.create({ data: { tenantId, name: `Sentetik ${tag} İcra`, city: 'Ankara' } });
    const id = (await db.case.create({
      data: {
        ...by, fileNumber: `${tag}-${suffix}`, executionFileNumber: `2026/${tag}`, type: 'GENERAL_EXECUTION', status: 'ACTIVE', clientId: clients[0], executionOfficeId: office.id,
        principalAmount: D(60000), currency: 'TRY', caseDate: new Date('2026-03-02'), startDate: new Date('2026-03-02'),
      } as never,
    })).id;
    for (const who of [this.admin, this.partner, this.second]) await db.caseLawyer.create({ data: { caseId: id, lawyerId: who.lawyerId, casePermissions: who === this.second ? { canEditFinance: true } : undefined } });
    for (const [i, clientId] of clients.entries()) await db.caseClient.create({ data: { caseId: id, clientId, role: i ? 'ORTAK_ALACAKLI' : 'ALACAKLI' } });
    const debtorId = (await db.debtor.create({ data: { tenantId, type: 'INDIVIDUAL', name: `Sentetik Borçlu ${tag}` } })).id;
    const caseDebtorId = (await db.caseDebtor.create({ data: { caseId: id, debtorId } })).id;
    const due = await db.due.create({ data: { caseId: id, type: 'PRINCIPAL', amount: D(60000), dueDate: new Date('2026-01-05'), description: 'Sentetik fatura' } });
    const claim = await db.claimItem.create({
      data: {
        tenantId, caseId: id, itemType: 'PRINCIPAL', originalAmount: D(60000), demandedAmount: D(60000), amount: D(60000), currency: 'TRY', dueDate: new Date('2026-01-05'), description: 'Sentetik alacak', interestAccrualStatus,
        ...(interestAccrualStatus === 'NO_INTEREST' ? { noInterestReason: 'Sentetik karar', noInterestConfirmedById: this.second.userId, noInterestConfirmedAt: new Date('2026-03-02') } : {}),
        ...(interestAccrualStatus === 'ACCRUES' ? { interestType: 'YASAL', interestTypeCode: 'LEGAL_3095', interestStartDate: new Date('2026-03-02'), interestStartDateProvenance: 'MANUAL_LAWYER_CONFIRMED' } : {}),
      } as never,
    });
    const third = await db.thirdParty.create({ data: { tenantId, caseDebtorId, type: 'BANKA', name: 'Sentetik Banka', address: 'Sentetik adres' } });
    const external = await db.externalCase.create({
      data: { tenantId, caseDebtorId, externalOffice: 'Sentetik Dış İcra', externalCaseNo: `2026/${tag}`, counterpartyName: 'Sentetik karşı taraf', claimAmount: D(90000), attachmentStatus: 'HACIZ_KONDU', attachedAt: new Date('2026-04-01') } as never,
    });
    return { id, debtorId, caseDebtorId, ids: [claim.id, due.id, third.id, external.id] };
  }

  /** Üç yoldan tahsilat (dosya, haricî dosya, fazla ödeme) ve banka eşleşmesi: hepsi ürünün kendi yolundan yazılır. */
  async collect(who: Person, target: RecoveryCase, amounts: { receipt: number; external: number }) {
    const ok = async (path: string, body: object) => {
      const res = await this.post(who, path, body);
      if (res.status !== 201) throw new Error(`${path} → ${res.status} ${res.text}`);
      return res.body;
    };
    const receipt = await ok(`/cases/${target.id}/collections`, {
      idempotencyKey: `t-${target.id}`, amount: amounts.receipt, type: 'TAHSILAT', channel: 'BANKA', date: '2026-11-10', description: RECOVERY_WORD, payerName: RECOVERY_WORD,
    });
    const external = await ok(`/external-cases/${target.ids[3]}/collection`, { idempotencyKey: `d-${target.id}`, amount: amounts.external, date: '2026-11-11', description: RECOVERY_WORD });
    // Tahsilat oranından hesaplanan risk puanı: hesaplayan işin yazdığı iki satır (dosyanın güncelleme anı değişmez ki ölçü yalnız puanı görsün).
    await this.db.$executeRaw`UPDATE "Case" SET "riskScore" = 37 WHERE id = ${target.id}`;
    await this.db.riskReport.create({ data: { caseId: target.id, overallScore: 37, recommendedAction: RECOVERY_WORD } as never });
    return { receipt, external };
  }

  /** Kısıtlı profil uygulamadan tahsilat yazdırmaz: tam kurulumda yazılmış tahsilatın satırları doğrudan konur (tutarlar `collect` ile aynı). */
  async writeRows(target: RecoveryCase, amount: number) {
    const { db, tenantId } = this;
    const base = { tenantId, caseId: target.id };
    const collection = await db.collection.create({
      data: {
        ...base, caseDebtorId: target.caseDebtorId, amount: D(amount), currency: 'TRY', type: 'TAHSILAT', channel: 'BANKA', date: new Date('2026-11-10'),
        idempotencyKey: `t-${target.id}`, status: 'CONFIRMED', description: RECOVERY_WORD,
      } as never,
    });
    const entry = await db.ledgerEntry.create({ data: { ...base, collectionId: collection.id, entryType: 'PAYMENT', amount: D(amount), currency: 'TRY', description: RECOVERY_WORD } });
    await db.collectionOverpayment.create({ data: { ...base, collectionId: collection.id, sourceLedgerEntryId: entry.id, amount: D(amount - 60000), remainingAmount: D(amount - 60000), currency: 'TRY', caseDebtorId: target.caseDebtorId } });
    await db.claimItem.update({ where: { id: target.ids[0] }, data: { collectedAmount: D(60000) } });
    await db.externalCase.update({ where: { id: target.ids[3] }, data: { receivedAmount: D(90000), lastReceivedAt: new Date('2026-11-11'), attachmentStatus: 'KAPANDI', notes: RECOVERY_WORD } as never });
    await db.caseLifecycle.create({ data: { caseId: target.id, stage: 'PARTIAL_PAYMENT', action: 'TAHSILAT', description: RECOVERY_WORD } as never });
    await db.icrabotTimelineEntry.create({ data: { ...base, type: 'PAYMENT_RECEIVED', title: RECOVERY_WORD, body: { amount }, aggregateVersion: 1n } });
    await db.$executeRaw`UPDATE "Case" SET "riskScore" = 37 WHERE id = ${target.id}`;
    await db.riskReport.create({ data: { caseId: target.id, overallScore: 37, recommendedAction: RECOVERY_WORD } as never });
  }

  /** Olay kuyruğu, zamanlanmış işin çalıştırdığı yöntemle işlenir (yalnız bu büro): tahsilat olayının sonucu da çizelgeye ve bilgi deposuna yazılır. */
  async drainOutbox() {
    const { ActionHandlerService } = await import('../../icrabot/v28-engine/action-handler.service');
    return this.app.get(ActionHandlerService, { strict: false }).processPendingActions({ kind: 'tenant', tenantId: this.tenantId }, 500);
  }

  /** Bir dosyayla ilgili bütün okuma adresleri: yol parametreleri ve dosya / müvekkil / borçlu süzgeçleri. */
  caseUrls(target: RecoveryCase, clientId: string): { route: string; url: string }[] {
    return this.getRoutes().flatMap((route) => {
      let unknown = 0;
      const choices = (name: string) => /^case(Id)?$/i.test(name) ? [target.id] : /^clientId$/i.test(name) ? [clientId] : /^debtorId$/i.test(name) ? [target.debtorId]
        : /caseDebtor/i.test(name) ? [target.caseDebtorId] : /currency/i.test(name) ? ['TRY'] : /user|person/i.test(name) ? [this.partner.userId]
        : unknown++ ? [target.id] : [target.id, clientId, target.debtorId, target.caseDebtorId, ...target.ids];
      let urls = [route.replace(/^\/api/, '')];
      for (const [, name] of route.matchAll(/:(\w+)/g)) urls = urls.flatMap((url) => choices(name).map((value) => url.replace(`:${name}`, value)));
      if (!route.includes(':')) urls = [...urls, ...[`caseId=${target.id}`, `clientId=${clientId}`, `debtorId=${target.debtorId}`].map((query) => `${urls[0]}?${query}`)];
      return urls.map((url) => ({ route, url }));
    });
  }

  /** Yanıtların o anki hâli; saat ve süre alanları sabitlenir. */
  async snapshot(who: Person, targets: { route: string; url: string }[]) {
    const taken = new Map<string, string>();
    const queue = [...targets];
    const next = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const res = await this.get(who, job.url).buffer(true).parse(bytes).timeout(60_000).catch((error: Error) => ({ status: 599, body: Buffer.from(error.message) }));
        taken.set(job.url, `${res.status} ${normal(text(res.body as Buffer))}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, next));
    return taken;
  }
}

const bytes = (res: any, done: (error: Error | null, body: Buffer) => void) => {
  const parts: Buffer[] = [];
  res.on('data', (part: Buffer) => parts.push(Buffer.from(part)));
  res.on('end', () => done(null, Buffer.concat(parts)));
};
/** Excel / Word / UDF: sıkıştırma ve paket saati değil, içindeki metin karşılaştırılır. */
const text = (body: Buffer): string => body?.subarray(0, 2).toString() === 'PK'
  ? new AdmZip(body).getEntries().map((entry) => `${entry.entryName}\n${entry.getData().toString('utf8')}`).join('\n')
  : body?.subarray(0, 4).toString() === '%PDF' ? pdf(body) : String(body ?? '');
/** PDF: üst bilgideki üretim saati ve rastgele kimlik değil, sayfa içerikleri karşılaştırılır. */
const pdf = (body: Buffer): string => {
  const parts: string[] = [];
  for (let at = body.indexOf('stream\n'); at >= 0; at = body.indexOf('stream\n', at + 1)) {
    const end = body.indexOf('endstream', at + 7);
    if (end < 0) break;
    try { parts.push(inflateSync(body.subarray(at + 7, end)).toString('latin1')); } catch { parts.push(body.subarray(at + 7, end).toString('latin1')); }
    at = end + 9; // kapanış sözcüğü yeni başlangıç sayılmasın
  }
  return parts.join('\n');
};
const now = () => new Date().toISOString().slice(0, 10);
/** Yalnız çağrı anını ve süreyi yazan alanlar silinir; kayıt tarihleri kalır. */
function normal(text: string): string {
  return text
    .replace(new RegExp(`${now()}T\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?(Z|[+-]\\d\\d:?\\d\\d)?`, 'g'), '<an>')
    .replace(/"(durationMs|elapsedMs|latencyMs|uptime|requestId|traceId|correlationId|computeTimeMs|calculationTimeMs)":("[^"]*"|[\d.]+)/g, '"$1":0');
}
