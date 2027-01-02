'use client';

/**
 * TM3 Faz A — Müvekkil Genel Cari (client-level, READ-ONLY). scope=client.
 *
 * İki metrik grubu (kilitli karar):
 *  A) Müvekkile Özgü — temiz toplanır (caseClientId/clientId scope).
 *  B) Dosya Geneli / Paylaşılan Bağlam — müvekkile ATFEDİLMEZ (distinct caseId). Açık uyarı.
 * UI HESAP MOTORU DEĞİL: değerler backend'den (offsettableNetPosition yalnız BİLGİ).
 * Faz B-2: client-level immutable "Genel Ekstre" (Oluştur/Yenile) bu ekranda eklendi (yalnız CLIENT_SPECIFIC).
 * Mahsup butonu hâlâ YOK (Faz C). Summary/movements salt-okuma kalır.
 *
 * G1 — PARA BİRİMİ KAPSAMI: bu görünüm yalnız istenen para biriminin (TL) kayıtlarını kapsar; çevirme / birleştirme YOK.
 *  Müvekkilin başka para biriminde kaydı / dosyası olup olmadığı SUNUCUDAN gelir (`paraBirimiDurumu`, `paraBirimiKapsami`);
 *  UI bunu kendisi çıkarmaz. Kapsam DIŞI dosyanın dosya-para-birimine-bağlı hücreleri "—" + açıklama ile gösterilir
 *  (₺0,00 yazılmaz); kapsamdaki gerçek sıfır ₺0,00 olarak kalır.
 *
 * B-2.2 (frontend-only, salt-layout): Genel Cari = fixed-viewport dashboard.
 *  - Kök: xl'de flex-1 + overflow-hidden (sayfa scroll'u YOK; min-h-0 zinciri).
 *  - SUMMARY DECK (A+B) sabit kalır (shrink-0), scroll etmez.
 *  - WORKSPACE: Dosya Kırılımı (üst, full width) + Birleşik Hareketler/Genel Ekstre (alt) — her biri kendi içinde scroll.
 *  - Muhasebe davranışı, label'lar, scope ayrımı, API DEĞİŞMEDİ.
 */

import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Card, Badge, Spinner, Button } from '@hukuk/ui';
import { Wallet, Send, CheckCircle, Landmark, Building2, Info, AlertCircle, Scale, AlertTriangle, ArrowLeftRight, HelpCircle, Lightbulb } from 'lucide-react';
import {
  clientAccountingApi,
  formatMoneyString,
  type ClientAccountingCurrencyStatus,
  type ClientCaseBreakdownItem,
  type ClientCaseCurrencyScope,
} from '@/lib/api/client-accounting';
import { clientOffsetApi, buildOffsetRecommendation, type OffsetEligibility, type OffsetRecommendation } from '@/lib/api/client-offset';
import { AccountingPanel } from './AccountingPanel';
import { AdvanceAmount, hasNoAdvanceAccount, noAdvanceAccountText } from './AdvanceAmount';
import { AccountingTable } from './AccountingTable';
import { ClientMovementsTable } from './ClientMovementsTable';
import { ClientLevelStatementSection } from './ClientLevelStatementSection';
import { OffsetDrawer } from './OffsetDrawer';
import { readRefusalText } from './read-refusal';
import { offsetBlockedExpenses } from './offset-blocked-expenses';
import { ClientCariNativeSummary } from './ClientCariNativeSummary';

interface ClientCariViewProps {
  clientId: string;
  currency?: string;
  nativeSummary?: boolean;
}

export function ClientCariView({ clientId, currency = 'TRY', nativeSummary = false }: ClientCariViewProps) {
  const summaryQ = useQuery({
    queryKey: ['client-cari-summary', clientId, currency],
    queryFn: () => clientAccountingApi.getClientSummary(clientId, currency),
    enabled: !!clientId,
  });
  const [mahsupOpen, setMahsupOpen] = useState(false); // C-2b Mahsup Side Drawer (hook early-return'den ÖNCE)
  // S8-A — kart "İncele ve Hazırla" ile drawer'a verilecek ön-seçim (plain Mahsup butonunda null).
  const [suggestion, setSuggestion] = useState<{ payableCaseClientId?: string; expenseRequestId?: string; amount?: string } | null>(null);
  // UX-v2a (DASH-5) — mahsup uygunluk rozeti: summary-level eligibility (drawer ile AYNI key → react-query dedupe).
  // YALNIZ UX flag; backend enforcement (PARTNER/MANAGER → 403) DEĞİŞMEZ.
  const eligQ = useQuery({
    queryKey: ['client-offset-eligibility', clientId, currency],
    queryFn: () => clientOffsetApi.getEligibility(clientId, currency),
    enabled: !!clientId,
  });
  // S8-A — Mahsup Önerisi (FE-only; eligibility'den türetilir; pairing SIRALANMAZ; pendingDistribution ASLA kaynak değil).
  const reco = useMemo(() => buildOffsetRecommendation(eligQ.data), [eligQ.data]);

  if (summaryQ.isLoading) {
    return (
      <div className="flex min-h-0 items-center justify-center p-8 xl:flex-1">
        <Spinner className="w-6 h-6" />
      </div>
    );
  }
  if (summaryQ.isError || !summaryQ.data) {
    return (
      // loading erken-return'ü ile aynı dashboard sizing/centering (xl:flex-1 + ortala).
      <div className="flex min-h-0 items-center justify-center p-8 xl:flex-1">
        <Card className="flex items-center gap-2 p-4 text-red-600">
          <AlertCircle className="w-5 h-5" />
          <span className="text-sm">{readRefusalText(summaryQ.error, 'Genel cari yüklenemedi.')}</span>
        </Card>
      </div>
    );
  }

  const s = summaryQ.data;
  const cur = s.currency || currency;
  const M = (v: string) => formatMoneyString(v, cur);

  return (
    <div className="flex min-h-0 flex-col gap-3 xl:flex-1 xl:overflow-hidden">
      {nativeSummary ? <div className="min-h-0 space-y-2 xl:max-h-[52vh] xl:overflow-auto">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border bg-white p-2">
          <span className="text-xs">Mevcut işlemler, hareketler ve ekstre bağlamı: {cur}</span>
          <div className="flex items-center gap-2"><OffsetStatusBadge elig={eligQ.data} loading={eligQ.isLoading} />
            <Button variant="default" size="lg" onClick={() => { setSuggestion(null); setMahsupOpen(true); }}>
              <ArrowLeftRight className="mr-1.5 h-4 w-4" /> Mahsup
            </Button></div>
        </div>
        {reco && <OffsetRecommendationCard reco={reco} canApply={eligQ.data?.canApply === true} currency={cur}
          onPrepare={() => { setSuggestion({ payableCaseClientId: reco.payableCaseClientId, expenseRequestId: reco.expenseRequestId, amount: reco.amount }); setMahsupOpen(true); }} />}
        <ClientCariNativeSummary clientId={clientId} />
      </div> : <>
      <CurrencyScopeNotice currency={cur} status={s.paraBirimiDurumu} />
      {/* ── SUMMARY DECK — sabit, scroll etmez (shrink-0) ─────────────────────────── */}
      <div className="grid shrink-0 gap-3 xl:grid-cols-[1.5fr_1fr]">
        {/* A — Müvekkile Özgü Cari */}
        <Card className="p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Wallet className="h-5 w-5 text-emerald-600" />
              <h2 className="text-base font-bold text-gray-900">Müvekkile Özgü Cari</h2>
              {summaryQ.isFetching && <Spinner className="ml-1 h-4 w-4" />}
            </div>
            {/* UX-v2a — Finans Durum Rozeti (DASH-5, sol) + primary Mahsup butonu (DASH-4, sağ) */}
            <div className="flex items-center gap-2">
              <OffsetStatusBadge elig={eligQ.data} loading={eligQ.isLoading} />
              {/* C-2b — Mahsup Side Drawer tetikleyici (yetki backend; yetkisiz drawer read-only açılır). Plain buton = ön-seçimsiz. */}
              <Button variant="default" size="lg" onClick={() => { setSuggestion(null); setMahsupOpen(true); }}>
                <ArrowLeftRight className="mr-1.5 h-4 w-4" /> Mahsup
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5 xl:grid-cols-3">
            <Metric
              icon={Wallet}
              accent="text-emerald-700"
              label="Müvekkile Borç (Net)"
              value={M(s.clientScoped.payableNet)}
              note={outOfScopeNote(s.paraBirimiDurumu)}
            />
            <Metric icon={CheckCircle} accent="text-green-700" label="Müvekkile Ödenen" value={M(s.clientScoped.paidToClient)} />
            <Metric icon={Send} accent="text-amber-700" label="Talep Edilen Masraf" value={M(s.clientScoped.expenseRequested)} />
            <Metric icon={CheckCircle} accent="text-green-700" label="Tahsil Edilen Masraf" value={M(s.clientScoped.expensePaid)} />
            <Metric icon={Send} accent="text-amber-700" label="Ödenmemiş Masraf" value={M(s.clientScoped.expenseUnpaid)} />
            <Metric
              icon={Scale}
              accent="text-gray-700"
              label="Bilgi Amaçlı Net Pozisyon"
              value={M(s.clientScoped.offsettableNetPosition)}
              note="Bilgi amaçlıdır; defter kaydı/mahsup DEĞİLDİR."
            />
          </div>
          {/* S8-A — Mahsup Önerisi kartı (yalnız mahsuba uygun çift varsa). Pairing seçmez/sıralamaz; drawer'ı ön-doldurur. */}
          {reco && (
            <OffsetRecommendationCard
              reco={reco}
              canApply={eligQ.data?.canApply === true}
              currency={cur}
              onPrepare={() => {
                setSuggestion({
                  payableCaseClientId: reco.payableCaseClientId,
                  expenseRequestId: reco.expenseRequestId,
                  amount: reco.amount,
                });
                setMahsupOpen(true);
              }}
            />
          )}
        </Card>

        {/* B — Dosya Geneli / Paylaşılan Bağlam */}
        <Card className="p-3">
          <div className="mb-1 flex items-center gap-2">
            <Landmark className="h-5 w-5 text-slate-600" />
            <h2 className="text-base font-bold text-gray-900">Dosya Geneli / Paylaşılan Bağlam</h2>
          </div>
          <div className="mb-2.5 flex items-start gap-2 rounded-md border border-blue-100 bg-blue-50 p-2 text-[11px] text-blue-800">
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Bu tutarlar <strong>dosya genelidir</strong>. Çoklu alacaklı dosyalarda doğrudan seçili müvekkile ait kabul edilmez.
            </span>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
            <Metric icon={Building2} accent="text-indigo-700" label="Borçlu Tahsilatı" value={M(s.caseScopedContext.debtorCollection)} />
            <Metric
              icon={Wallet}
              accent="text-indigo-700"
              label="Dağıtım Bekleyen"
              value={M(s.caseScopedContext.pendingDistribution)}
              note={
                Number(s.caseScopedContext.allocationHeld ?? 0) > 0
                  ? `Bunun ${M(s.caseScopedContext.allocationHeld ?? '0')} tutarı mahsubu bekliyor — dağıtıma kapalı`
                  : undefined
              }
            />
            {/* B02-EK-4: hiçbir dosyada avans hesabı yoksa tutar yazılmaz; "hesap yok" sıfır bakiye değildir. */}
            <Metric
              icon={Landmark}
              accent="text-slate-800"
              label="Masraf/Avans Bakiyesi"
              value={hasNoAdvanceAccount(s.caseScopedContext) ? '—' : M(s.caseScopedContext.advanceBalance)}
              note={hasNoAdvanceAccount(s.caseScopedContext) ? noAdvanceAccountText(cur) : s.caseScopedContext.advanceNote}
            />
          </div>
          {s.needsReview && (
            <div className="mt-2.5 flex items-start gap-2 rounded-md border border-red-100 bg-red-50 p-2 text-xs text-red-700">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                <strong>Kontrol gerekli:</strong> bir veya daha fazla dosyada dağıtım bekleyen tutar negatif hesaplandı.
                Tahsilat/disposition kayıtları kontrol edilmeli.
              </span>
            </div>
          )}
        </Card>
      </div>

      </>}

      {/* ── WORKSPACE — xl'de flex-1 (iç scroll panelleri); altında klasik akış (fallback) ───── */}
      <div className={nativeSummary ? "grid min-h-0 gap-3 xl:flex-1 xl:grid-rows-1" : "grid min-h-0 gap-3 xl:flex-1 xl:grid-rows-[minmax(0,0.9fr)_minmax(0,1.1fr)]"}>
        {!nativeSummary && <>
        {/* Satır 1 — Dosya Kırılımı (full width; kendi içinde scroll + sticky header) */}
        <AccountingPanel
          ariaLabel="Dosya kırılımı tablosu"
          focusable
          className="min-h-0 min-w-0"
          title={
            <>
              <Building2 className="h-5 w-5 shrink-0 text-gray-600" />
              <h2 className="text-base font-bold text-gray-900">Dosya Kırılımı</h2>
              <Badge variant="secondary" className="ml-1">
                {s.caseBreakdown.length} dosya
              </Badge>
            </>
          }
          footer={
            <p className="text-[11px] text-gray-400">
              Soldaki sütunlar (Müv. Borç/Ödenen/Masraf) müvekkile özgüdür; sağdaki (Borçlu Tahsilatı/Dağıtım
              Bekleyen/Masraf-Avans) dosya genelidir ve çoklu alacaklıda müvekkile atfedilmez. Ortak dosyada
              Masraf-Avans sütunu yalnız bu müvekkilin avansını gösterir.
            </p>
          }
        >
          {s.caseBreakdown.length === 0 ? (
            <div className="px-4 py-6 text-center text-sm text-gray-500">Muhasebeye konu dosya yok.</div>
          ) : (
            <AccountingTable
              head={
                <>
                  <th>Dosya</th>
                  <th>Rol</th>
                  <th className="text-right">Müv. Borç Net</th>
                  <th className="text-right">Müv. Ödenen</th>
                  <th className="text-right">Talep Masraf</th>
                  <th className="text-right">Tahsil Masraf</th>
                  <th className="text-right">Ödenmemiş Masraf</th>
                  <th className="text-right">Borçlu Tahsilatı</th>
                  <th className="text-right">Dağıtım Bekleyen</th>
                  <th className="text-right">Masraf/Avans</th>
                  <th>Kontrol</th>
                </>
              }
            >
              {s.caseBreakdown.map((r) => (
                <tr key={r.caseId} className={`hover:bg-gray-50 ${r.needsReview ? 'bg-red-50' : ''}`}>
                  {/* A — müvekkile özgü */}
                  <td className="whitespace-nowrap">
                    {r.caseNumber}
                    <CaseScopeBadge scope={r.paraBirimiKapsami} />
                  </td>
                  <td className="whitespace-nowrap">{r.role}</td>
                  <td className="text-right">{outOfScope(r) ? <OutOfScopeCell scope={r.paraBirimiKapsami} /> : M(r.payableNet)}</td>
                  <td className="text-right">{outOfScope(r) ? <OutOfScopeCell scope={r.paraBirimiKapsami} /> : M(r.paidToClient)}</td>
                  <td className="text-right">{M(r.expenseRequested)}</td>
                  <td className="text-right">{M(r.expensePaid)}</td>
                  <td className="text-right" title={typeof r.expenseUnpaid === 'string' && r.expenseUnpaid !== '' ? undefined : 'Ödenmemiş masraf doğrulanamadı.'}>
                    {typeof r.expenseUnpaid === 'string' && r.expenseUnpaid !== '' ? M(r.expenseUnpaid) : '—'}
                  </td>
                  {/* B — dosya geneli (nötr renk) */}
                  <td className="text-right text-gray-500">{outOfScope(r) ? <OutOfScopeCell scope={r.paraBirimiKapsami} /> : M(r.debtorCollection)}</td>
                  <td className="text-right text-gray-500">
                    {outOfScope(r) ? <OutOfScopeCell scope={r.paraBirimiKapsami} /> : M(r.pendingDistribution)}
                    {!outOfScope(r) && Number(r.allocationHeld ?? 0) > 0 && (
                      <div className="text-[10px] text-amber-700" title="Mahsubu bekleyen tahsilat dağıtıma kapalıdır">
                        mahsubu bekleyen: {M(r.allocationHeld ?? '0')}
                      </div>
                    )}
                  </td>
                  <td className="text-right text-gray-500"><AdvanceAmount scope={r} currency={cur} /></td>
                  <td>
                    {r.needsReview ? (
                      <span
                        className="inline-flex items-center gap-1 text-red-700"
                        title="Dağıtım bekleyen tutar negatif hesaplandı. Tahsilat/disposition kayıtları kontrol edilmeli."
                      >
                        <AlertTriangle className="h-3 w-3" /> Kontrol gerekli
                      </span>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </AccountingTable>
          )}
        </AccountingPanel>

        </>}

        {/* Satır 2 — Birleşik Hareketler (sol) + Müvekkil Genel Ekstresi (sağ). Mahsup Geçmişi+reverse → C-2C. */}
        <div className="grid min-h-0 grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)] lg:grid-rows-1">
          {/* Birleşik Hareketler — Faz A-MOV (read-only; mahsup/ekstre/export YOK, running balance YOK) */}
          <ClientMovementsTable
            clientId={clientId}
            currency={cur}
            cases={s.caseBreakdown.map((b) => ({ caseId: b.caseId, caseNumber: b.caseNumber }))}
            className="min-h-0 min-w-0"
          />

          {/* Müvekkil Genel Ekstresi — Faz B-2 (client-level immutable; yalnız CLIENT_SPECIFIC, mahsup YOK) */}
          <ClientLevelStatementSection
            clientId={clientId}
            currency={cur}
            cases={s.caseBreakdown.map((b) => ({ caseId: b.caseId, caseNumber: b.caseNumber }))}
            className="min-h-0 min-w-0"
          />
        </div>
      </div>

      {/* C-2b — Mahsup Side Drawer (D1: overlay; layout etkilemez). Başarı→query invalidation + kapanış drawer içinde. */}
      {/* S8-A — kart "Hazırla" ile initialSelection; kapanışta ön-seçim temizlenir (plain buton tekrar boş açar). */}
      <OffsetDrawer
        clientId={clientId}
        currency={cur}
        isOpen={mahsupOpen}
        initialSelection={suggestion ?? undefined}
        onClose={() => { setMahsupOpen(false); setSuggestion(null); }}
      />
    </div>
  );
}

/** G1 — dosya kapsam dışı mı (sunucu beyanı)? Beyan yoksa (eski sunucu) hücreler olduğu gibi gösterilir. */
function outOfScope(row: ClientCaseBreakdownItem): boolean {
  return row.paraBirimiKapsami?.kapsam === 'DISI';
}

/** G1 — üst ölçeğin "dahil değil" notu (yalnız sunucu kapsam dışı kayıt bildirdiyse). */
function outOfScopeNote(status?: ClientAccountingCurrencyStatus): string | undefined {
  if (!status?.kapsamDisiKayitVar) return undefined;
  const parts: string[] = [];
  if (status.kapsamDisiParaBirimleri.length > 0) parts.push(`${status.kapsamDisiParaBirimleri.join(', ')} kayıtları`);
  if (status.belirsizParaBirimiKayitSayisi > 0) parts.push('para birimi belirlenemeyen kayıtlar');
  return `${parts.join(' ve ')} dahil değil.`;
}

/**
 * G1 — kapsam beyanı şeridi. Kapsam dışı bilgi SUNUCUDAN gelir; sunucu bildirmediyse (eski sunucu) yalnız kapsam
 * cümlesi yazılır ve "başka para biriminde kayıt yok" İDDİA EDİLMEZ.
 */
function CurrencyScopeNotice({ currency, status }: { currency: string; status?: ClientAccountingCurrencyStatus }) {
  const flagged = status?.kapsamDisiKayitVar === true;
  return (
    <div
      role="status"
      data-testid="cari-para-birimi-kapsami"
      className={`flex shrink-0 items-start gap-2 rounded-md border p-2 text-[12px] ${
        flagged ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-600'
      }`}
    >
      {flagged ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <Info className="mt-0.5 h-4 w-4 shrink-0" />}
      <span>
        {flagged ? (
          status?.mesaj
        ) : status ? (
          <>
            Bu görünüm yalnız <strong>{currency}</strong> kayıtlarını kapsar. Müvekkilin başka para biriminde kaydı görünmüyor.
          </>
        ) : (
          <>
            Bu görünüm yalnız <strong>{currency}</strong> kayıtlarını kapsar.
          </>
        )}
      </span>
    </div>
  );
}

/** G1 — dosya satırındaki kapsam rozeti (DISI / KISMI); TAM'da hiçbir şey yazılmaz. */
function CaseScopeBadge({ scope }: { scope?: ClientCaseCurrencyScope }) {
  if (!scope || scope.kapsam === 'TAM') return null;
  const label =
    scope.kapsam === 'DISI'
      ? `${scope.dosyaParaBirimi || 'Belirsiz para birimli'} dosya — bu para birimi toplamına dahil değil`
      : `${[
          ...scope.kapsamDisiParaBirimleri,
          ...(scope.belirsizParaBirimiKayitSayisi > 0 ? ['para birimi belirlenemeyen'] : []),
        ].join(', ')} kayıtları dahil değil`;
  return (
    <div
      data-testid="dosya-para-birimi-rozeti"
      className="mt-0.5 whitespace-normal text-[10px] font-medium text-amber-700"
      title={scope.mesaj ?? undefined}
    >
      {label}
    </div>
  );
}

/** G1 — kapsam DIŞI dosyada dosya para birimine bağlı hücre: sıfır DEĞİL, "bu görünümde yok". */
function OutOfScopeCell({ scope }: { scope?: ClientCaseCurrencyScope }) {
  return (
    <span
      data-testid="kapsam-disi-hucre"
      className="text-gray-400"
      title={scope?.mesaj ?? 'Bu para birimi toplamına dahil değil'}
      aria-label="Kapsam dışı (bu para birimi toplamına dahil değil)"
    >
      —
    </span>
  );
}

function Metric({
  icon: Icon,
  accent,
  label,
  value,
  note,
}: {
  icon: React.ComponentType<{ className?: string }>;
  accent: string;
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="rounded-lg border p-2.5">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-gray-500">
        <Icon className={`h-4 w-4 ${accent}`} />
        {label}
      </div>
      {/* UX-v2b (DASH-3): kart para 24px/700/tabular-nums — finans panelinde rakam metinden önemli. */}
      <div className={`mt-0.5 whitespace-nowrap text-2xl font-bold tabular-nums ${accent}`}>{value}</div>
      {note && <div className="mt-1 text-[11px] text-gray-400">{note}</div>}
    </div>
  );
}

/**
 * S8-A — Mahsup Önerisi kartı (FE-only). Rozetten farkı: somut tutar/sayı + ön-doldurulmuş drawer girişi.
 * KURAL: pairing seçmez/sıralamaz (yalnız tek-seçenekli bacak ön-seçilir); tutar bağlayıcı değil (backend preview doğrular);
 * kaynak yalnız mevcut alacak (CLIENT_PAYABLE) — "dağıtım bekleyen" ASLA. canApply=false → CTA "İncele" (uygulama vaadi yok).
 */
function OffsetRecommendationCard({
  reco,
  canApply,
  currency,
  onPrepare,
}: {
  reco: OffsetRecommendation;
  canApply: boolean;
  currency: string;
  onPrepare: () => void;
}) {
  const M = (v: string) => formatMoneyString(v, currency);
  // CTA: yetkisiz→"İncele" (uygulama vaadi yok) · 1×1→"İncele ve Hazırla" · çoklu→"Mahsup Hazırla".
  const cta = !canApply ? 'İncele' : reco.mode === 'exact' ? 'İncele ve Hazırla' : 'Mahsup Hazırla';
  return (
    <div className="mt-2.5 flex items-center justify-between gap-3 rounded-lg border border-indigo-100 bg-indigo-50/50 px-3 py-2">
      <div className="flex min-w-0 items-start gap-2">
        <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" />
        <div className="min-w-0 text-[12px] leading-snug">
          {reco.mode === 'exact' ? (
            <>
              {/* 1×1: somut tutar = min(backend string); ASLA toplam masraf (₺9.201,60) "mahsup edilebilir" denmez. */}
              <div className="font-semibold text-indigo-800">{M(reco.suggestedAmount!)} mahsup için hazır</div>
              <div className="text-gray-500">Önizlemede doğrulanır.{!canApply && ' · yalnız Partner/Manager uygular'}</div>
            </>
          ) : (
            <>
              {/* Çoklu: yalnız SAYI (kaynak/masraf); tutar/sıralama yok — sistem eşleştirme yapmaz. */}
              <div className="font-semibold text-indigo-800">Mahsup Hazırlanabilir · {reco.bucketCount} kaynak · {reco.expenseCount} masraf</div>
              <div className="text-gray-500">Mevcut müvekkile borçtan masraf kapatmak için mahsup hazırlanabilir.{!canApply && ' · yalnız Partner/Manager uygular'}</div>
            </>
          )}
        </div>
      </div>
      <Button variant="outline" size="sm" className="shrink-0" onClick={onPrepare}>
        {cta}
      </Button>
    </div>
  );
}

/**
 * UX-v2a (DASH-5) — Finans Durum Rozeti: mahsup uygunluğunu drawer AÇMADAN gösterir (4-state + nokta + tooltip).
 * YALNIZ UX flag (eligibility'den türetilir); backend enforcement (create/reverse PARTNER/MANAGER 403) DEĞİŞMEZ.
 */
export function OffsetStatusBadge({ elig, loading }: { elig?: OffsetEligibility; loading: boolean }) {
  let label: string;
  let dot: string;
  let cls: string;
  let tip: string;
  if (loading || !elig) {
    label = 'Kontrol ediliyor…';
    dot = 'bg-gray-300';
    cls = 'text-gray-500 border-gray-200 bg-gray-50';
    tip = 'Mahsup uygunluğu kontrol ediliyor.';
  } else if (!elig.canApply) {
    label = 'Yetki Yok';
    dot = 'bg-gray-400';
    cls = 'text-gray-600 border-gray-200 bg-gray-50';
    tip = 'Mahsup yalnız Partner/Manager tarafından yapılabilir. (Görünüm salt-okunur.)';
  } else {
    const hasPayable = (elig.eligiblePayableBuckets?.length ?? 0) > 0;
    const hasExpense = (elig.eligibleExpenseRequests?.length ?? 0) > 0;
    // F07 R03 K8 — ödenmemiş masraf var ama mahsuba kapalı: "masraf borcu yok" denmez (yanındaki tutarla çelişirdi).
    const hasBlockedExpense = !hasExpense && offsetBlockedExpenses(elig).length > 0;
    if (hasPayable && hasExpense) {
      label = 'Mahsup Yapılabilir';
      dot = 'bg-emerald-500';
      cls = 'text-emerald-700 border-emerald-200 bg-emerald-50';
      tip = 'Müvekkile ödenecek kesinleşmiş alacak ve ödenmemiş masraf borcu var; mahsup yapılabilir.';
    } else if (!hasPayable && !hasExpense) {
      label = 'Uygun Kalem Yok';
      dot = 'bg-amber-500';
      cls = 'text-amber-700 border-amber-200 bg-amber-50';
      tip = hasBlockedExpense
        ? 'Mahsup için kesinleşmiş alacak bulunmuyor; ödenmemiş masraf da mahsuba kapalı. Nedeni Mahsup panelinde yazar.'
        : 'Mahsup için ne kesinleşmiş alacak ne de ödenmemiş masraf borcu bulunuyor.';
    } else if (!hasPayable) {
      label = 'Alacak Kaynağı Yok';
      dot = 'bg-amber-500';
      cls = 'text-amber-700 border-amber-200 bg-amber-50';
      tip = 'Mahsup yapılabilmesi için müvekkile ödenecek kesinleşmiş bir alacak bulunmalıdır.';
    } else if (hasBlockedExpense) {
      label = 'Masraf Mahsuba Kapalı';
      dot = 'bg-amber-500';
      cls = 'text-amber-700 border-amber-200 bg-amber-50';
      tip = 'Ödenmemiş masraf var ama mahsuba kapalı. Nedeni ve yapılacak işlem Mahsup panelinde yazar.';
    } else {
      label = 'Masraf Borcu Yok';
      dot = 'bg-amber-500';
      cls = 'text-amber-700 border-amber-200 bg-amber-50';
      tip = 'Mahsup yapılabilmesi için ödenmemiş bir masraf borcu bulunmalıdır.';
    }
  }
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${cls}`}
      title={tip}
      aria-label={`Mahsup durumu: ${label}`}
    >
      <span className={`h-2 w-2 rounded-full ${dot}`} aria-hidden />
      {label}
      <HelpCircle className="h-3 w-3 opacity-60" aria-hidden />
    </span>
  );
}

export default ClientCariView;
