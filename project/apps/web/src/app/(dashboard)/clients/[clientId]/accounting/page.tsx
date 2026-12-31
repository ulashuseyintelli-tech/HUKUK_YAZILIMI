'use client';

/**
 * TM3 Faz 7 — Müvekkil Muhasebesi sayfası.  Route: /clients/:clientId/accounting?caseId=
 *
 * Tasarım kilitleri (Ulaş):
 *  - UI bir HESAP MOTORU DEĞİLDİR. Her kart backend'in döndürdüğü tek alanı gösterir; UI hiçbir
 *    bakiye/borç toplamı HESAPLAMAZ (otorite backend). Tek birleşik "balance" YOKTUR.
 *  - Faz 7-V: 5 PARA GERÇEĞİ ayrı kutularda — karışmasın:
 *      1) Müvekkile Borç (Net)  = proceeds (POSTED CLIENT_PAYABLE − RECORDED ClientPayout)
 *      2) Müvekkilden Talep Edilen Masraf  = ExpenseRequest (seçili müvekkil) — müvekkile borç DEĞİL
 *      3) Müvekkilden Tahsil Edilen Masraf = ExpenseRequest ödenen
 *      4) Masraf/Avans Bakiyesi = CaseBalance/BalanceLedger — payout defteri DEĞİL
 *      5) Borçlu Tahsilatı = dosyaya borçludan gelen tahsilat — otomatik müvekkile borç DEĞİL
 *  - Finansal scope: proceeds/payout = caseClientId; masraf = seçili clientId; avans/tahsilat = dosya.
 *  - Para birimi: proceeds/payout/borçlu tahsilatı dosyanın kayıtlı para birimiyle (backend `cases`); masraf TL;
 *    avans bakiyesi kendi para birimiyle. Tutar çevrilmez, farklı para birimleri toplanmaz.
 *  - Ekstre (ClientStatement) üret/yenile bu sayfada YOK (ayrı mutation gate = Faz 7-E).
 */

import { useState, type ComponentType, type ReactNode } from 'react';
import { useParams, useSearchParams, useRouter, usePathname } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Card, Badge, Spinner, Button } from '@hukuk/ui';
import { Wallet, Send, CheckCircle, Landmark, Building2, FileText, FolderOpen, AlertCircle, Plus } from 'lucide-react';
import {
  clientAccountingApi,
  formatMoneyString,
  ROLE_LABELS,
  type ClientAccountingCase,
} from '@/lib/api/client-accounting';
import { sharedAdvanceText } from '@/components/client-accounting/AdvanceAmount';
import { PayoutCreateModal } from '@/components/client-accounting/PayoutCreateModal';
import { PendingPayoutRequests } from '@/components/client-accounting/PendingPayoutRequests';
import { AdvanceMovementsSection } from '@/components/client-accounting/AdvanceMovementsSection';
import { CaseReceiptsSection } from '@/components/client-accounting/CaseReceiptsSection';
import { HeldClientMessagesSection } from '@/components/client-accounting/HeldClientMessagesSection';
import { StatementSection } from '@/components/client-accounting/StatementSection';
import { ClientCariView } from '@/components/client-accounting/ClientCariView';
import { AccountingTable } from '@/components/client-accounting/AccountingTable';
import { FinancialStatementPanel } from '@/components/client-accounting/FinancialStatementPanel';
import { readRefusalText } from '@/components/client-accounting/read-refusal';

const PAGE_SIZE = 20;
/**
 * Masraf talepleri TL tarifesinden yazılır (ExpenseRequest para birimi TRY; özet ucu para birimi döndürmez).
 * Dosyanın para birimiyle biçimlenmez: dövizli dosyada TL masraf dövizmiş gibi görünmesin.
 */
const EXPENSE_CURRENCY = 'TRY';

/** Dosyada avans hesabı yok (B02-EK-4 ile aynı ifade): sıfır bakiye ya da bir para birimiyle yazılmaz (sunucu `exists:false` döner). */
const NO_ADVANCE_RECORD = 'Avans hesabı yok';

export default function ClientAccountingPage() {
  const params = useParams();
  const clientId = params.clientId as string;
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const caseIdParam = searchParams.get('caseId');
  const [page, setPage] = useState(1);
  const [showPayoutModal, setShowPayoutModal] = useState(false);
  const queryClient = useQueryClient();

  // 1) Müvekkilin dosyaları (+ caseClientId resolve)
  const casesQ = useQuery({
    queryKey: ['client-accounting-cases', clientId],
    queryFn: () => clientAccountingApi.getCases(clientId),
    enabled: !!clientId,
  });

  const cases = casesQ.data ?? [];
  // scope=case YALNIZ geçerli bir dosya seçiliyse; aksi halde (caseId yok/geçersiz) scope=client
  // (Genel Cari / Tüm Dosyalar = DEFAULT). Müvekkil kartına girince önce genel cari gelir.
  const selected: ClientAccountingCase | undefined = caseIdParam
    ? cases.find((c) => c.caseId === caseIdParam)
    : undefined;
  const scope: 'client' | 'case' = selected ? 'case' : 'client';
  const caseId = selected?.caseId;
  const caseClientId = selected?.caseClientId;
  const currency = selected?.currency ?? 'TRY';

  // Kart 1 — Müvekkile Borç (Net) / proceeds (caseClientId-scope, backend otorite)
  const outstandingQ = useQuery({
    queryKey: ['client-accounting-outstanding', caseId, caseClientId, currency],
    queryFn: () => clientAccountingApi.getOutstanding(caseId!, caseClientId!, currency),
    enabled: !!caseId && !!caseClientId,
  });

  // Ödeme talebi ile bu okuma aynı izin kapısındadır (owner kararı 27.12.2026, soru 17-B): okuma reddedildiyse talep de reddedilir.
  // Soru 51 (B): tutarı görebilen herkes ödeme talebi açamaz; nedeni sunucu yazar.
  const payoutRequestDenied = outstandingQ.data?.payoutRequestDenied;
  const payoutDenied = !!payoutRequestDenied || (outstandingQ.error as { status?: unknown } | null)?.status === 403;

  // Kart 2/3 — Seçili müvekkilin masraf özeti (ExpenseRequest, clientId filtreli)
  const expenseQ = useQuery({
    queryKey: ['client-accounting-expense', caseId, clientId, EXPENSE_CURRENCY],
    queryFn: () => clientAccountingApi.getExpenseSummary(caseId!, clientId, EXPENSE_CURRENCY),
    enabled: !!caseId && !!clientId,
  });

  // Kart 4 — Masraf/Avans bakiyesi (dosya-level). S41: ortak dosyada sunucu dosya toplamı yerine bu müvekkilin avansını verir. Yalnız
  // dosyanın kapılarına bağlıdır; müvekkilin bütün dosyalarını isteyen cari özetine sorulmaz (yalnız kendi dosyasını gören kişi de okur).
  const balanceQ = useQuery({
    queryKey: ['client-accounting-balance', caseId, clientId],
    queryFn: () => clientAccountingApi.getCaseBalance(caseId!, clientId),
    enabled: !!caseId && !!clientId,
  });
  const advance = balanceQ.data && balanceQ.data.exists !== false ? balanceQ.data : undefined;

  // Kart 5 — Borçlu tahsilatı (calculation-summary.toplamTahsilat, dosya-level)
  const collectionQ = useQuery({
    queryKey: ['client-accounting-debtor-collection', caseId],
    queryFn: () => clientAccountingApi.getDebtorCollectionTotal(caseId!),
    enabled: !!caseId,
  });

  // Müvekkile yapılan ödemeler (paginated)
  const payoutsQ = useQuery({
    queryKey: ['client-accounting-payouts', caseId, caseClientId, currency, page],
    queryFn: () =>
      clientAccountingApi.listPayouts({
        caseId: caseId!,
        caseClientId: caseClientId!,
        currency,
        page,
        limit: PAGE_SIZE,
      }),
    enabled: !!caseId && !!caseClientId,
  });

  const onSelectCase = (newCaseId: string) => {
    setPage(1);
    if (!newCaseId) {
      router.replace(pathname); // "Genel Cari / Tüm Dosyalar" → scope=client
    } else {
      router.replace(`${pathname}?caseId=${encodeURIComponent(newCaseId)}`);
    }
  };

  // ── Loading / empty (dosya yok) durumları ──────────────────────────────────
  if (casesQ.isLoading) {
    return (
      <div className="h-full flex items-center justify-center p-8">
        <Spinner className="w-6 h-6" />
      </div>
    );
  }

  if (casesQ.isError) {
    return (
      <div className="p-4">
        <Card className="p-4 flex items-center gap-2 text-red-600">
          <AlertCircle className="w-5 h-5" />
          <span className="text-sm">Müvekkil dosyaları yüklenemedi.</span>
        </Card>
      </div>
    );
  }

  if (cases.length === 0) {
    return (
      <div className="p-4">
        <PageHeader />
        <Card className="p-8 mt-4 flex flex-col items-center gap-2 text-gray-500">
          <FolderOpen className="w-8 h-8" />
          {/* Sunucu, dosyası olmayan müvekkil ile kişinin göremediği dosyada aynı boş listeyi verir; metin ikisinde de aynı ve doğrudur. */}
          <span className="text-center text-sm">Bu müvekkilin muhasebesi için görebildiğiniz dosya yok. Dosyası varsa görmek için o dosyada görevli olmanız gerekir.</span>
        </Card>
      </div>
    );
  }

  const totalPages = payoutsQ.data ? Math.max(1, Math.ceil(payoutsQ.data.total / PAGE_SIZE)) : 1;

  return (
    // B-2.2: Genel Cari (scope=client) = fixed-viewport dashboard (>=xl: overflow-hidden, panel iç scroll).
    // Case-scope DOKUNULMADI: klasik sayfa scroll'u korunur (overflow-auto). Yükseklik dashboard
    // layout'tan gelir (main = flex-1 overflow-auto); burada 100dvh calc YOK.
    // xl altında bölümler ekran yüksekliğine sığmak için ezilmez (ezilen kartlar üst üste biniyordu); sayfa kayar.
    // pb-24 (dosya görünümü): en alttaki içerik, kayan "Hızlı İşlemler" düğmesinin üstüne kadar kaydırılabilir.
    <div
      className={`h-full min-h-0 flex flex-col p-4 gap-4 ${
        scope === 'client' ? 'overflow-auto xl:overflow-hidden [&>*]:shrink-0 xl:[&>*]:shrink' : 'overflow-auto pb-24 [&>*]:shrink-0'
      }`}
    >
      <PageHeader />

      {/* Dosya seçici */}
      <Card className="p-4 shrink-0">
        <label className="block text-xs font-medium text-gray-500 mb-1">Kapsam / Dosya</label>
        <div className="flex items-center gap-3 flex-wrap">
          <select
            value={scope === 'client' ? '' : (selected?.caseId ?? '')}
            onChange={(e) => onSelectCase(e.target.value)}
            className="border rounded px-3 py-2 text-sm min-w-[280px]"
          >
            <option value="">Genel Cari / Tüm Dosyalar</option>
            {cases.map((c) => (
              <option key={c.caseId} value={c.caseId}>
                {c.caseNumber}
                {c.executionFileNumber ? ` — İcra: ${c.executionFileNumber}` : ''}
              </option>
            ))}
          </select>
          {scope === 'case' && selected ? (
            <Badge variant="secondary">{ROLE_LABELS[selected.role] ?? selected.role}</Badge>
          ) : (
            <Badge variant="secondary">Genel Cari</Badge>
          )}
        </div>
      </Card>

      {/* Genel Cari (client scope) — DEFAULT görünüm */}
      {scope === 'client' && <ClientCariView clientId={clientId} currency="TRY" nativeSummary />}

      {/* Dosya bazlı muhasebe (case scope) — dosya seçilince mevcut 5-kart + payout + ekstre */}
      {scope === 'case' && selected && caseId && caseClientId && (
        <>
      {/* 5 PARA GERÇEĞİ — ayrı kutular (karışmasın) */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
        {/* 1 — Müvekkile Borç (Net) / proceeds + Ödeme Kaydet (Faz7 #559) */}
        <SummaryCard
          icon={Wallet}
          accent="text-emerald-600"
          valueAccent="text-emerald-700"
          title="Müvekkile Borç (Net)"
          loading={outstandingQ.isLoading}
          error={outstandingQ.isError}
          errorText={readRefusalText(outstandingQ.error, 'Yüklenemedi.')}
          errorId="payout-denied-reason"
          fetching={outstandingQ.isFetching}
          value={outstandingQ.data ? formatMoneyString(outstandingQ.data.outstanding, currency) : null}
          note={
            <>
              Tahsilatlardan müvekkile ödenecek tutar. Masraf talepleri bu tutara <strong>dâhil değildir</strong>.
              {payoutRequestDenied && <span id="payout-denied-reason" className="mt-1 block">{payoutRequestDenied}</span>}
            </>
          }
          action={
            <Button size="sm" onClick={() => setShowPayoutModal(true)} disabled={!caseId || !caseClientId || outstandingQ.isLoading || payoutDenied} aria-describedby={payoutDenied ? 'payout-denied-reason' : undefined}>
              <Plus className="w-4 h-4 mr-1" /> Ödeme Talebi Oluştur
            </Button>
          }
        />

        {/* 2 — Müvekkilden Talep Edilen Masraf */}
        <SummaryCard
          icon={Send}
          accent="text-amber-600"
          valueAccent="text-amber-700"
          title="Müvekkilden Talep Edilen Masraf"
          loading={expenseQ.isLoading}
          error={expenseQ.isError}
          errorText={readRefusalText(expenseQ.error, 'Yüklenemedi.')}
          fetching={expenseQ.isFetching}
          value={expenseQ.data ? formatMoneyString(String(expenseQ.data.totalRequested), EXPENSE_CURRENCY) : null}
          sub={expenseQ.data
            ? typeof expenseQ.data.expenseUnpaid === 'string' && expenseQ.data.expenseUnpaid !== '' && expenseQ.data.expenseUnpaidCurrency === EXPENSE_CURRENCY
              ? `Ödenmemiş: ${formatMoneyString(expenseQ.data.expenseUnpaid, EXPENSE_CURRENCY)}`
              : 'Ödenmemiş: doğrulanamadı.'
            : undefined}
          note="Müvekkilden istenen masraf/avans tutarı. Müvekkile borç değildir."
        />

        {/* 3 — Müvekkilden Tahsil Edilen Masraf */}
        <SummaryCard
          icon={CheckCircle}
          accent="text-green-600"
          valueAccent="text-green-700"
          title="Müvekkilden Tahsil Edilen Masraf"
          loading={expenseQ.isLoading}
          error={expenseQ.isError}
          errorText={readRefusalText(expenseQ.error, 'Yüklenemedi.')}
          fetching={expenseQ.isFetching}
          value={expenseQ.data ? formatMoneyString(String(expenseQ.data.totalPaid), EXPENSE_CURRENCY) : null}
          note="Müvekkilin ödediği masraf/avans tutarı."
        />

        {/* 4 — Masraf/Avans Bakiyesi */}
        <SummaryCard
          icon={Landmark}
          accent="text-slate-600"
          valueAccent="text-slate-800"
          title="Masraf/Avans Bakiyesi"
          loading={balanceQ.isLoading}
          error={balanceQ.isError}
          errorText={readRefusalText(balanceQ.error, 'Yüklenemedi.')}
          fetching={balanceQ.isFetching}
          value={
            balanceQ.data
              ? !advance
                ? NO_ADVANCE_RECORD
                : !advance.advanceShared
                  ? formatMoneyString(advance.balance, advance.currency)
                  : advance.advanceShared.registered === null ? '—' : formatMoneyString(advance.advanceShared.registered, advance.currency)
              : null
          }
          sub={advance?.advanceShared ? sharedAdvanceText(advance.advanceShared, advance.currency) : undefined}
          note={advance?.advanceShared
            ? advance.advanceShared.registered === null
              ? 'Müvekkilin masraf avansı hesaplanamadı. Dosya toplamı gösterilmez.' // neden sunucudan gelir; ortaklık varsayılmaz
              : 'Dosyada birden çok müvekkil var; bu müvekkilin kayıtlı masraf avansıdır. Dosya toplamı gösterilmez.'
            : 'Seçili dosyanın masraf avansı bakiyesi. Müvekkile yapılan ödemeler burada yer almaz.'}
        />

        {/* 5 — Borçlu Tahsilatı */}
        <SummaryCard
          icon={Building2}
          accent="text-indigo-600"
          valueAccent="text-indigo-700"
          title="Borçlu Tahsilatı"
          loading={collectionQ.isLoading}
          error={collectionQ.isError}
          errorText={readRefusalText(collectionQ.error, 'Yüklenemedi.')}
          fetching={collectionQ.isFetching}
          value={collectionQ.data != null ? formatMoneyString(String(collectionQ.data), currency) : null}
          note="Borçludan dosyaya gelen tahsilatlar. Otomatik olarak müvekkile borç anlamına gelmez."
        />
      </div>

      {/* PAYOUT-APPROVAL-2 PR-2b — onay bekleyen/onaylanmış ödeme talepleri (boşsa gizli). */}
      <PendingPayoutRequests caseId={caseId} caseClientId={caseClientId} />

      {/* Ödeme geçmişi */}
      <Card className="p-4">
        <div className="flex items-center gap-2 mb-3">
          <FileText className="w-5 h-5 text-gray-600" />
          <h2 className="text-base font-bold text-gray-900">Müvekkile Ödemeler</h2>
          {payoutsQ.data && (
            <Badge variant="secondary" className="ml-1">
              {payoutsQ.data.total} kayıt
            </Badge>
          )}
          {payoutsQ.isFetching && <Spinner className="w-4 h-4 ml-1" />}
        </div>

        {payoutsQ.isError ? (
          <div className="flex items-center gap-2 text-red-600 text-sm py-4">
            <AlertCircle className="w-4 h-4" />
            <span>{readRefusalText(payoutsQ.error, 'Ödemeler yüklenemedi.')}</span>
          </div>
        ) : !payoutsQ.data || payoutsQ.data.items.length === 0 ? (
          <div className="text-sm text-gray-500 py-6 text-center">
            Bu dosya/alacaklı için kayıtlı ödeme yok.
          </div>
        ) : (
          <>
            {/* UX-v2c (DASH-8 tutarlılık): payouts tablosu da paylaşılan AccountingTable kabuğunu kullanır
                (14px tabular-nums · sağ-para font-semibold · sticky thead) + thin-scrollbar. Veri/davranış AYNI. */}
            <div className="thin-scrollbar overflow-auto rounded-lg border">
              <AccountingTable
                head={
                  <>
                    <th>Tarih</th>
                    <th className="text-right">Tutar</th>
                    <th>Durum</th>
                    <th>Not</th>
                  </>
                }
              >
                {payoutsQ.data.items.map((p) => (
                  <tr key={p.id} className="hover:bg-gray-50">
                    <td className="whitespace-nowrap text-gray-600">{new Date(p.paidAt).toLocaleString('tr-TR')}</td>
                    <td className="text-right">{formatMoneyString(p.amount, p.currency)}</td>
                    <td>
                      <Badge variant="secondary">{p.status === 'RECORDED' ? 'Kaydedildi' : p.status}</Badge>
                    </td>
                    <td className="text-gray-600">{p.note ?? '—'}</td>
                  </tr>
                ))}
              </AccountingTable>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center justify-end gap-2 mt-3 text-sm">
                <button
                  className="px-2 py-1 border rounded disabled:opacity-40"
                  disabled={page <= 1 || payoutsQ.isFetching}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Önceki
                </button>
                <span className="text-gray-500">
                  {page} / {totalPages}
                </span>
                <button
                  className="px-2 py-1 border rounded disabled:opacity-40"
                  disabled={page >= totalPages || payoutsQ.isFetching}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Sonraki
                </button>
              </div>
            )}
          </>
        )}
      </Card>

      {/* Masraf avansı hareketleri — elle yazım ve hareketin müvekkili (FINAL R04 K2-A) */}
      {caseId && <AdvanceMovementsSection key={`${caseId}:${clientId}`} caseId={caseId} clientId={clientId} caseCurrency={currency} account={balanceQ.data} accountFailed={balanceQ.isError} />}

      {/* Ortak dosyada bekletilen mali iletiler (owner kararı 27.12.2026, soru 15-A): önizleme + açık onay, tek tek. */}
      {caseId && <HeldClientMessagesSection key={`ileti:${caseId}:${clientId}`} caseId={caseId} clientId={clientId} />}

      {/* Dosyaya dekont yükleme (owner kararı 27.12.2026, soru 8-A): düzeltmelerin dayanağı; para kaydı oluşturmaz. */}
      {caseId && <CaseReceiptsSection key={`dekont:${caseId}:${clientId}`} caseId={caseId} clientId={clientId} />}

      {/* Müvekkil Ekstresi — Faz 7-E: liste + Oluştur/Yenile (immutable snapshot, period-scoped) */}
      {caseId && (
        <StatementSection
          caseId={caseId}
          clientId={clientId}
          currency={currency}
          caseOpenedAt={selected?.caseOpenedAt ?? null}
        />
      )}

      {/* ACCT-5B — Muhasebe Defteri: AccountingJournal-kaynaklı, canlı okunan defter (snapshot DEĞİL). */}
      {caseId && (
        <FinancialStatementPanel
          caseId={caseId}
          clientId={clientId}
          caseClientId={caseClientId ?? null}
          currency={currency}
          caseOpenedAt={selected?.caseOpenedAt ?? null}
        />
      )}

      {showPayoutModal && selected && caseId && caseClientId && (
        <PayoutCreateModal
          caseId={caseId}
          caseClientId={caseClientId}
          currency={currency}
          outstanding={outstandingQ.data?.outstanding ?? null}
          caseLabel={`${selected.caseNumber}${selected.executionFileNumber ? ` — İcra: ${selected.executionFileNumber}` : ''}`}
          onClose={() => setShowPayoutModal(false)}
          onSuccess={(result) => {
            setShowPayoutModal(false);
            // PAYOUT-APPROVAL-2 PR-2b: artık payout HENÜZ RECORDED değil — yalnız onay talebi
            // oluştu. "Onay Bekleyen Ödeme Talepleri" listesini tazele (yeni talep hemen görünsün);
            // outstanding/payouts/statement finalize'da GERÇEKTEN değiştiği için o tazeleme finalize
            // başarısında yapılır (bkz. PendingPayoutRequests.tsx).
            queryClient.invalidateQueries({ queryKey: ['client-payout-approval-requests'] });
            alert(result.status === 'APPROVED'
              ? 'Mevcut onay talebi getirildi. Geçerlilik ve ödeme kaydını "Onay Bekleyen Ödeme Talepleri" listesinden kontrol edin.'
              : 'Ödeme onay talebi oluşturuldu. Onaylandıktan sonra "Onay Bekleyen Ödeme Talepleri" listesinden kesinleştirebilirsiniz.');
          }}
        />
      )}
        </>
      )}
    </div>
  );
}

/** Tek para gerçeği kartı — backend'in döndürdüğü değeri gösterir; UI hesap YAPMAZ. */
function SummaryCard({
  icon: Icon,
  accent,
  valueAccent,
  title,
  value,
  sub,
  note,
  loading,
  error,
  errorText = 'Yüklenemedi.',
  errorId,
  fetching,
  action,
}: {
  icon: ComponentType<{ className?: string }>;
  accent: string;
  valueAccent: string;
  title: string;
  value: string | null;
  sub?: string;
  note: ReactNode;
  loading?: boolean;
  error?: boolean;
  /** Hata metni; sunucunun yazdığı neden varsa o. */
  errorText?: string;
  /** Pasif düğmenin nedeni olarak bağlanan hata metninin kimliği. */
  errorId?: string;
  fetching?: boolean;
  action?: ReactNode;
}) {
  return (
    <Card className="p-4 flex flex-col">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon className={`w-5 h-5 ${accent}`} />
          {/* UX-v2c (DASH-3): case-scope kart başlığı da client-scope ile aynı — 16px/700. */}
          <h2 className="text-base font-bold text-gray-900">{title}</h2>
        </div>
        <div className="flex items-center gap-2">
          {fetching && <Spinner className="w-4 h-4" />}
          {action}
        </div>
      </div>

      <div className="mt-2">
        {error ? (
          <div className="flex items-center gap-2 text-red-600 text-sm">
            <AlertCircle className="w-4 h-4" />
            <span id={errorId}>{errorText}</span>
          </div>
        ) : loading || value === null ? (
          <Spinner className="w-5 h-5" />
        ) : (
          // UX-v2c (DASH-3): kart para 24px/700/tabular-nums — client-scope Metric ile birebir aynı standart.
          <div className={`text-2xl font-bold tabular-nums ${valueAccent}`}>{value}</div>
        )}
        {sub && !error && value !== null && <div className="text-xs text-gray-500 mt-0.5">{sub}</div>}
      </div>

      <div className="mt-2 text-[11px] text-gray-500 leading-snug">{note}</div>
    </Card>
  );
}

function PageHeader() {
  return (
    <div className="shrink-0">
      <h1 className="text-xl font-bold text-gray-900">Müvekkil Muhasebesi</h1>
      <p className="text-sm text-gray-500">
        Varsayılan: <strong>Genel Cari</strong> (müvekkilin tüm dosyaları). Bir dosya seçince o dosyanın
        bazlı muhasebesine (5 para gerçeği + ekstre) inilir.
      </p>
    </div>
  );
}
