"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { FileText, Calculator, Loader2, Download, Search } from "lucide-react";
import { UnverifiedInterestNotice } from "@/components/interest/UnverifiedInterestNotice";
import { turkeyToday } from "@/lib/turkey-calendar";
import { DebtChangePanel } from "@/components/finance/DebtChangePanel";
import { CaseNumberChoices, loadByCaseNumber, type ReportCaseMatch } from "./report-case-number";
import { formatReportAmount as formatCurrency, reportCaseStatusLabel, reportDebtorRoleLabel, reportInterestTypeLabel, reportRateText } from "./report-interest-display";

interface CaseDebtReportData {
  caseInfo: {
    id: string;
    fileNumber: string;
    executionFileNumber?: string;
    clientName: string;
    status: string;
    openDate: string;
  };
  debtors: { id: string; name: string; tcNo?: string; role: string }[];
  claimDetails: {
    principalAmount: number | null;
    currency: string;
    /** Hesaplanamadıysa null (0 değil); neden interestUnavailableReason'dadır */
    interestAmount: number | null;
    interestUnavailableReason?: string;
    /** false: faiz tutarı doğrulanmamış oranla hesaplandı. */
    interestVerified?: boolean;
    /** Bütün faiz dönemleri doğrulanmış oran satırına mı dayanıyor? Uyarı bandını belirler; gelmediyse `interestVerified` okunur. */
    interestRatesVerified?: boolean;
    /** Tutar ve güne göre ortalama yıllık yüzde. */
    interestRate?: number;
    /** Dönemlerin farklı oranları, dönem sırasıyla. */
    interestRates?: number[];
    interestType?: string;
    interestStartDate?: string;
    interestEndDate: string;
    expenseAmount: number | null;
    feeAmount: number | null;
    attorneyFeeAmount: number | null;
    otherAmount: number | null;
    totalClaim: number | null;
  };
  collectionDetails: {
    totalCollected: number;
    collectionCount: number;
    /** Sunucu tahsilatların anapara / faiz ayrımını doğrulayamadıysa false; kırılım ve kalanlar null gelir. */
    allocationVerified?: boolean;
    byType: Record<string, number> | null;
    lastCollectionDate?: string;
    /** K3-L: mahsubu bekletilen tahsilat — totalCollected / remainingDebt içinde DEĞİL */
    allocationHeldAmount?: number;
    allocationHeldCount?: number;
    /** Bekleyen tutarların para birimi başına dökümü; farklı para birimleri toplanmaz */
    allocationHeldByCurrency?: Array<{ currency: string; amount: number }>;
  };
  balance: {
    remainingDebt: number | null;
    remainingPrincipal: number | null;
    remainingInterest: number | null;
    remainingExpense: number | null;
    remainingFee: number | null;
    remainingAttorneyFee: number | null;
    remainingOther?: number | null;
  };
  /** Raporun para birimi dışındaki borçlar; üstteki toplamlara dahil değildir */
  otherCurrencies?: { currency: string; totalClaim: number | null; remainingDebt: number | null; totalCollected: number; reason?: string }[];
  calculationDate: string;
  generatedAt: string;
}

export function CaseDebtReport() {
  const [caseId, setCaseId] = useState("");
  // K3-L KP-11: varsayılan hesap tarihi Türkiye takvimine göre bugün
  const [calculationDate, setCalculationDate] = useState(() => turkeyToday());
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<CaseDebtReportData | null>(null);
  const [error, setError] = useState("");
  const [choices, setChoices] = useState<ReportCaseMatch[]>([]);

  /** `pickedId`: aynı numaralı dosyalar arasından seçilen dosya. */
  const loadReport = async (pickedId?: string) => {
    if (!caseId.trim()) {
      setError("Lütfen dosya numarası girin");
      return;
    }
    setLoading(true);
    setError("");
    setChoices([]);
    try {
      const params = new URLSearchParams();
      if (calculationDate) params.append("calculationDate", calculationDate);
      const read = (id: string) => api.get(`/reports/case-debt/${id}?${params}`);
      const result = pickedId ? { data: await read(pickedId) } : await loadByCaseNumber(caseId, read);
      if ("choices" in result) {
        setChoices(result.choices);
        setReport(null);
      } else setReport(result.data.data?.data);
    } catch (err) {
      // Sunucunun iletisi hata nesnesinin gövdesindedir; kapsam dışı dosya var olmayanla aynı "Dosya bulunamadı"yı alır (K-EK-09).
      setError(toActionErrorMessage(err, "Rapor yüklenemedi"));
      setReport(null);
    } finally {
      setLoading(false);
    }
  };

  // Kalan yoksa nedeni ayrılır: tahsilatın anapara / faiz ayrımı doğrulanamadı ya da faiz hesaplanamadı
  const formatRemaining = (amount: number | null | undefined, currency?: string) =>
    amount == null && report?.collectionDetails.allocationVerified === false ? "Doğrulanamadı" : formatCurrency(amount ?? null, currency);

  const rateText = report && reportRateText(report.claimDetails.interestRates, report.claimDetails.interestRate);

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString("tr-TR");
  };

  return (
    // pb-20: son değerler, kayan "Hızlı İşlemler" düğmesinin üstüne kadar kaydırılabilir.
    <div className="space-y-6 pb-20">
      {/* Arama Formu */}
      <div className="bg-white rounded-xl border p-6">
        <h3 className="font-semibold mb-4 flex items-center gap-2">
          <Calculator className="h-5 w-5 text-primary" />
          Dosya Borç Raporu (Kapak Hesabı)
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label htmlFor="case-debt-dosya-no" className="block text-sm font-medium mb-1">Dosya numarası</label>
            <input
              id="case-debt-dosya-no"
              type="text"
              value={caseId}
              onChange={(e) => setCaseId(e.target.value)}
              placeholder="Dosya numarası girin..."
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Hesaplama Tarihi</label>
            <input
              type="date"
              value={calculationDate}
              onChange={(e) => setCalculationDate(e.target.value)}
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
            />
          </div>
          <div className="flex items-end">
            <button
              onClick={() => loadReport()}
              disabled={loading}
              className="w-full px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary/90 disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              Hesapla
            </button>
          </div>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Büro dosya numarası ya da icra dosya numarası (ör. 2026/123).</p>
        <CaseNumberChoices choices={choices} onPick={loadReport} />
        {error && <p className="text-red-500 text-sm mt-2">{error}</p>}
      </div>

      {/* Rapor Sonucu */}
      {report && (
        <div className="space-y-4">
          {(report.claimDetails.interestRatesVerified ?? report.claimDetails.interestVerified) === false && <UnverifiedInterestNotice />}
          {/* Dosya Bilgileri */}
          <div className="bg-white rounded-xl border p-6">
            <div className="flex items-center justify-between mb-4">
              <h4 className="font-semibold flex items-center gap-2">
                <FileText className="h-5 w-5" />
                Dosya Bilgileri
              </h4>
              <span className="text-sm text-muted-foreground">
                Hesaplama: {formatDate(report.calculationDate)}
              </span>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <div>
                <p className="text-sm text-muted-foreground">Dosya No</p>
                <p className="font-medium">{report.caseInfo.fileNumber}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">İcra Dosya No</p>
                <p className="font-medium">{report.caseInfo.executionFileNumber || "-"}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Müvekkil</p>
                <p className="font-medium">{report.caseInfo.clientName}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Durum</p>
                <p className="font-medium">{reportCaseStatusLabel(report.caseInfo.status)}</p>
              </div>
            </div>
            {/* Borçlular */}
            {report.debtors.length > 0 && (
              <div className="mt-4 pt-4 border-t">
                <p className="text-sm font-medium mb-2">Borçlular</p>
                <div className="flex flex-wrap gap-2">
                  {report.debtors.map((d) => (
                    <span key={d.id} className="px-3 py-1 bg-gray-100 rounded-full text-sm">
                      {d.name} ({reportDebtorRoleLabel(d.role)})
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Alacak Kalemleri */}
          <div className="bg-white rounded-xl border p-6">
            <h4 className="font-semibold mb-4">Alacak Kalemleri</h4>
            {report.claimDetails.interestUnavailableReason && (
              <p role="alert" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                {report.claimDetails.interestUnavailableReason}
              </p>
            )}
            <div className="space-y-3">
              <div className="flex justify-between py-2 border-b">
                <span>Ana Para</span>
                <span className="font-medium">
                  {formatCurrency(report.claimDetails.principalAmount, report.claimDetails.currency)}
                </span>
              </div>
              <div className="flex justify-between py-2 border-b">
                <div>
                  <span>Faiz</span>
                  {rateText && (
                    <span className="text-sm text-muted-foreground ml-2">
                      ({rateText} · {reportInterestTypeLabel(report.claimDetails.interestType)})
                    </span>
                  )}
                </div>
                <span className="font-medium">
                  {formatCurrency(report.claimDetails.interestAmount, report.claimDetails.currency)}
                </span>
              </div>
              <div className="flex justify-between py-2 border-b">
                <span>Masraflar</span>
                <span className="font-medium">
                  {formatCurrency(report.claimDetails.expenseAmount, report.claimDetails.currency)}
                </span>
              </div>
              <div className="flex justify-between py-2 border-b">
                <span>Harçlar</span>
                <span className="font-medium">
                  {formatCurrency(report.claimDetails.feeAmount, report.claimDetails.currency)}
                </span>
              </div>
              <div className="flex justify-between py-2 border-b">
                <span>Vekalet Ücreti</span>
                <span className="font-medium">
                  {formatCurrency(report.claimDetails.attorneyFeeAmount, report.claimDetails.currency)}
                </span>
              </div>
              {Number(report.claimDetails.otherAmount ?? 0) > 0 && (
                <div className="flex justify-between py-2 border-b" data-testid="case-debt-other">
                  <span>Diğer yan alacaklar</span>
                  <span className="font-medium">{formatCurrency(report.claimDetails.otherAmount, report.claimDetails.currency)}</span>
                </div>
              )}
              <div className="flex justify-between py-2 bg-primary/10 rounded px-2">
                <span className="font-semibold">Toplam Alacak</span>
                <span className="font-bold text-primary">
                  {formatCurrency(report.claimDetails.totalClaim, report.claimDetails.currency)}
                </span>
              </div>
            </div>
          </div>

          {/* Tahsilat ve Bakiye */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Tahsilat Özeti */}
            <div className="bg-white rounded-xl border p-6">
              <h4 className="font-semibold mb-4">Tahsilat Özeti</h4>
              <div className="space-y-3">
                <div className="flex justify-between">
                  <span>Toplam Tahsilat</span>
                  <span className="font-medium text-green-600">
                    {formatCurrency(report.collectionDetails.totalCollected, report.claimDetails.currency)}
                  </span>
                </div>
                <div className="flex justify-between text-sm text-muted-foreground">
                  <span>Tahsilat Sayısı</span>
                  <span>{report.collectionDetails.collectionCount}</span>
                </div>
                {(report.collectionDetails.allocationHeldByCurrency?.length || Number(report.collectionDetails.allocationHeldAmount ?? 0) > 0) && (
                  <div className="flex justify-between text-sm text-amber-800" data-testid="case-debt-allocation-held">
                    <span>
                      Mahsubu bekleyen tahsilat
                      {report.collectionDetails.allocationHeldCount ? ` (${report.collectionDetails.allocationHeldCount})` : ""}
                      {" — borçtan düşülmedi"}
                    </span>
                    <span className="font-medium">
                      {report.collectionDetails.allocationHeldByCurrency?.length
                        ? report.collectionDetails.allocationHeldByCurrency.map((held) => formatCurrency(Number(held.amount), held.currency)).join(" + ")
                        : formatCurrency(Number(report.collectionDetails.allocationHeldAmount), report.claimDetails.currency)}
                    </span>
                  </div>
                )}
                {report.collectionDetails.lastCollectionDate && (
                  <div className="flex justify-between text-sm text-muted-foreground">
                    <span>Son Tahsilat</span>
                    <span>{formatDate(report.collectionDetails.lastCollectionDate)}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Kalan Borç */}
            <div className="bg-red-50 rounded-xl border border-red-200 p-6" data-testid="case-debt-remaining">
              <h4 className="font-semibold mb-4 text-red-800">Kalan Borç</h4>
              <div className="text-3xl font-bold text-red-600 mb-4">
                {formatRemaining(report.balance.remainingDebt, report.claimDetails.currency)}
              </div>
              {report.collectionDetails.allocationVerified === false && (
                <p className="mb-3 text-sm text-red-800">
                  Tahsilatların anapara ve faiz ayrımı doğrulanamadı; kalan tutarlar bu yüzden gösterilmiyor. Dosyanın faiz
                  bilgilerini ve tahsilatların mahsubunu kontrol edin.
                </p>
              )}
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span>Kalan Ana Para</span>
                  <span>{formatRemaining(report.balance.remainingPrincipal, report.claimDetails.currency)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Kalan Faiz</span>
                  <span>{formatRemaining(report.balance.remainingInterest, report.claimDetails.currency)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Kalan Masraf</span>
                  <span>{formatRemaining(report.balance.remainingExpense, report.claimDetails.currency)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Kalan Harç</span>
                  <span>{formatRemaining(report.balance.remainingFee, report.claimDetails.currency)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Kalan Vekalet Ücreti</span>
                  <span>{formatRemaining(report.balance.remainingAttorneyFee, report.claimDetails.currency)}</span>
                </div>
                {Number(report.balance.remainingOther ?? report.claimDetails.otherAmount ?? 0) > 0 && (
                  <div className="flex justify-between" data-testid="case-debt-remaining-other">
                    <span>Kalan diğer yan alacak</span>
                    <span>{formatRemaining(report.balance.remainingOther, report.claimDetails.currency)}</span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Başka para birimindeki borçlar */}
          {(report.otherCurrencies ?? []).map((row) => (
            <div key={row.currency} className="bg-white rounded-xl border p-6 space-y-2 text-sm" data-testid={`case-debt-currency-${row.currency}`}>
              <h4 className="font-semibold">{row.currency} borcu (yukarıdaki toplamlara dahil değildir)</h4>
              {row.reason && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800">{row.reason}</p>}
              <div className="flex justify-between">
                <span>Toplam Alacak</span>
                <span>{formatCurrency(row.totalClaim, row.currency)}</span>
              </div>
              <div className="flex justify-between">
                <span>Toplam Tahsilat</span>
                <span>{formatCurrency(row.totalCollected, row.currency)}</span>
              </div>
              <div className="flex justify-between">
                <span>Kalan Borç</span>
                <span>{formatCurrency(row.remainingDebt, row.currency)}</span>
              </div>
            </div>
          ))}

          <div className="bg-white rounded-xl border p-6">
            <DebtChangePanel caseId={report.caseInfo.id} until={report.calculationDate.slice(0, 10)} />
          </div>
        </div>
      )}
    </div>
  );
}