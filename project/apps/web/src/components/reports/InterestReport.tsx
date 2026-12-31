"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { TrendingUp, Loader2, Search, Calendar } from "lucide-react";
import { UnverifiedInterestNotice } from "@/components/interest/UnverifiedInterestNotice";
import { turkeyToday } from "@/lib/turkey-calendar";
import { CaseNumberChoices, loadByCaseNumber, type ReportCaseMatch } from "./report-case-number";
import { formatReportAmount as formatCurrency, reportInterestTypeLabel } from "./report-interest-display";

interface InterestReportData {
  caseInfo: {
    id: string;
    fileNumber: string;
    principalAmount: number | null;
    currency: string;
  };
  interestDetails: {
    type: string | null;
    rate: number | null;
    startDate: string;
    endDate: string;
    days: number;
    /** Hesaplanamadıysa null (0 değil); neden unavailableReason'dadır */
    calculatedAmount: number | null;
    unavailableReason?: string;
    /** Hesaplanan faizin içindeki, kayıttan gelen takip öncesi faiz */
    recordedInterest?: number | null;
    /** false: tutar doğrulanmamış oranla hesaplandı. */
    interestVerified?: boolean;
  };
  /** Oranın ya da matrahın değiştiği dönemler (bitiş günü hariç) */
  periods?: { startDate: string; endDate: string; days: number; rate: number; principal: number; interest: number }[];
  dailyBreakdown?: {
    date: string;
    principal: number;
    rate: number;
    dailyInterest: number;
    cumulativeInterest: number;
  }[];
  summary: {
    totalDays: number;
    averageRate: number | null;
    totalInterest: number | null;
  };
  generatedAt: string;
}

export function InterestReport() {
  const [caseId, setCaseId] = useState("");
  const [startDate, setStartDate] = useState("");
  // K3-L KP-11: varsayılan bitiş (hesap) tarihi Türkiye takvimine göre bugün
  const [endDate, setEndDate] = useState(() => turkeyToday());
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<InterestReportData | null>(null);
  const [error, setError] = useState("");
  const [choices, setChoices] = useState<ReportCaseMatch[]>([]);
  const [showDaily, setShowDaily] = useState(false);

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
      if (startDate) params.append("startDate", startDate);
      if (endDate) params.append("endDate", endDate);
      const read = (id: string) => api.get(`/reports/interest/${id}?${params}`);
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

  const formatDate = (dateStr: string) =>
    new Date(dateStr).toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric" });
  // Dönem içinde oran değiştiyse tek sayı tutar ve güne göre ortalamadır; dönemler ayrıca listelenir
  const rateLabel = (report?.periods?.length ?? 0) > 1 ? "Ortalama Oran" : "Yıllık Oran";
  const rateText = report?.interestDetails.rate == null ? "-" : `%${report.interestDetails.rate}`;

  return (
    <div className="space-y-6">
      {/* Arama Formu */}
      <div className="bg-white rounded-xl border p-6">
        <h3 className="font-semibold mb-4 flex items-center gap-2">
          <TrendingUp className="h-5 w-5 text-primary" />
          Faiz Hesaplama Raporu
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <label htmlFor="interest-dosya-no" className="block text-sm font-medium mb-1">Dosya numarası</label>
            <input
              id="interest-dosya-no"
              type="text"
              value={caseId}
              onChange={(e) => setCaseId(e.target.value)}
              placeholder="Dosya numarası girin..."
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Başlangıç Tarihi</label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-primary"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Bitiş Tarihi</label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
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
          {report.interestDetails.interestVerified === false && <UnverifiedInterestNotice />}
          {report.interestDetails.unavailableReason && (
            <p role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
              {report.interestDetails.unavailableReason}
            </p>
          )}
          {/* Özet Kartları */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <div className="bg-white rounded-xl border p-4">
              <p className="text-sm text-muted-foreground">Ana Para</p>
              <p className="text-xl font-bold">
                {formatCurrency(report.caseInfo.principalAmount, report.caseInfo.currency)}
              </p>
            </div>
            <div className="bg-white rounded-xl border p-4">
              <p className="text-sm text-muted-foreground">{rateLabel}</p>
              <p className="text-xl font-bold">{rateText}</p>
              <p className="text-xs text-muted-foreground">{reportInterestTypeLabel(report.interestDetails.type)}</p>
            </div>
            <div className="bg-white rounded-xl border p-4">
              <p className="text-sm text-muted-foreground">Toplam Gün</p>
              <p className="text-xl font-bold">{report.summary.totalDays}</p>
            </div>
            <div className="bg-green-50 rounded-xl border border-green-200 p-4">
              <p className="text-sm text-green-700">Toplam Faiz</p>
              <p className="text-xl font-bold text-green-600">
                {formatCurrency(report.summary.totalInterest, report.caseInfo.currency)}
              </p>
            </div>
          </div>

          {/* Faiz Detayları */}
          <div className="bg-white rounded-xl border p-6">
            <div className="flex items-center justify-between mb-4">
              <h4 className="font-semibold flex items-center gap-2">
                <Calendar className="h-5 w-5" />
                Faiz Hesaplama Detayı
              </h4>
              <div className="text-sm text-muted-foreground">
                {formatDate(report.interestDetails.startDate)} - {formatDate(report.interestDetails.endDate)}
              </div>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 p-4 bg-gray-50 rounded-lg">
              <div>
                <p className="text-sm text-muted-foreground">Faiz Türü</p>
                <p className="font-medium">{reportInterestTypeLabel(report.interestDetails.type)}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">{rateLabel}</p>
                <p className="font-medium">{rateText}</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Gün Sayısı</p>
                <p className="font-medium">{report.interestDetails.days} gün</p>
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Hesaplanan Faiz</p>
                <p className="font-medium text-green-600">
                  {formatCurrency(report.interestDetails.calculatedAmount, report.caseInfo.currency)}
                </p>
                {Number(report.interestDetails.recordedInterest ?? 0) > 0 && (
                  <p className="text-xs text-muted-foreground" data-testid="kayitli-faiz">
                    {formatCurrency(report.interestDetails.recordedInterest ?? null, report.caseInfo.currency)} tutarındaki kısmı kayıtlı takip öncesi faizdir; dönem tablosunda yer almaz.
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Oran dönemleri */}
          {report.periods && report.periods.length > 0 && (
            <div className="bg-white rounded-xl border p-6">
              <h4 className="font-semibold mb-4">Faiz Dönemleri</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="text-left px-3 py-2">Başlangıç</th>
                      <th className="text-left px-3 py-2">Bitiş (hariç)</th>
                      <th className="text-right px-3 py-2">Gün</th>
                      <th className="text-right px-3 py-2">Oran</th>
                      <th className="text-right px-3 py-2">Ana Para</th>
                      <th className="text-right px-3 py-2">Faiz</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {report.periods.map((p, i) => (
                      <tr key={i} data-testid="faiz-donemi">
                        <td className="px-3 py-2">{formatDate(p.startDate)}</td>
                        <td className="px-3 py-2">{formatDate(p.endDate)}</td>
                        <td className="px-3 py-2 text-right">{p.days}</td>
                        <td className="px-3 py-2 text-right">%{p.rate}</td>
                        <td className="px-3 py-2 text-right">{formatCurrency(p.principal, report.caseInfo.currency)}</td>
                        <td className="px-3 py-2 text-right">{formatCurrency(p.interest, report.caseInfo.currency)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Günlük Dağılım */}
          {report.dailyBreakdown && report.dailyBreakdown.length > 0 && (
            <div className="bg-white rounded-xl border p-6">
              <div className="flex items-center justify-between mb-4">
                <h4 className="font-semibold">Günlük Faiz Dağılımı</h4>
                <button
                  onClick={() => setShowDaily(!showDaily)}
                  className="text-sm text-primary hover:underline"
                >
                  {showDaily ? "Gizle" : `Göster (${report.dailyBreakdown.length} gün)`}
                </button>
              </div>
              {showDaily && (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="text-left px-3 py-2">Tarih</th>
                        <th className="text-right px-3 py-2">Ana Para</th>
                        <th className="text-right px-3 py-2">Oran (%)</th>
                        <th className="text-right px-3 py-2">Günlük Faiz</th>
                        <th className="text-right px-3 py-2">Kümülatif</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {report.dailyBreakdown.map((day, i) => (
                        <tr key={i} className="hover:bg-gray-50">
                          <td className="px-3 py-2">{day.date}</td>
                          <td className="px-3 py-2 text-right">
                            {formatCurrency(day.principal, report.caseInfo.currency)}
                          </td>
                          <td className="px-3 py-2 text-right">{day.rate}</td>
                          <td className="px-3 py-2 text-right">
                            {formatCurrency(day.dailyInterest, report.caseInfo.currency)}
                          </td>
                          <td className="px-3 py-2 text-right font-medium text-green-600">
                            {formatCurrency(day.cumulativeInterest, report.caseInfo.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}