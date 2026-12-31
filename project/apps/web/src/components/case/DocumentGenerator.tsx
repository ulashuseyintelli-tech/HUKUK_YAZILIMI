"use client";

import { useState, useEffect } from "react";
import {
  FileText,
  Download,
  Eye,
  AlertCircle,
  Check,
  Loader2,
  X,
  FileDown,
  Send,
} from "lucide-react";
import { api } from "@/lib/api";
import { resolveApiBaseUrl } from "@/lib/api-base-url";
import { reportClientError } from "@/lib/error-reporter";
import { AddressWarningList } from "./AddressWarningList";
import { DocumentSubjectChoice } from "./DocumentSubjectChoice";
import { PendingTextPreview } from "./PendingTextPreview";
import { SavedCaseDocuments } from "./SavedCaseDocuments";

interface DocumentTemplate {
  id: string;
  code: string;
  name: string;
  title: string;
  description?: string;
  category: string;
  subCategory?: string;
  currency?: string;
  iikMaddesi?: string;
  isRecommended?: boolean;
}

interface DocumentGeneratorProps {
  caseId: string;
  hasArticle4Request: boolean;
  subCategory?: string;
  currency?: string;
  onArticle4Change: (value: boolean) => void;
}

export function DocumentGenerator({
  caseId,
  hasArticle4Request,
  subCategory = "GENEL",
  currency = "TRY",
  onArticle4Change,
}: DocumentGeneratorProps) {
  const [templates, setTemplates] = useState<DocumentTemplate[]>([]);
  const [selectedTemplate, setSelectedTemplate] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  /** S44: hazır ihtar metninin sürümü ve onay durumu; sunucu bildirmediyse boştur. */
  const [previewTextNotice, setPreviewTextNotice] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  /** Belge yalnız onay bekleyen metin yüzünden durdu: filigranlı taslağı görülebilir. */
  const [textPending, setTextPending] = useState(false);
  /** Tek borçluya ilişkin şablon (haciz müzekkeresi) çok borçlu dosyada borçlu sorar. */
  const [debtorChoice, setDebtorChoice] = useState<{ templateCode: string; debtors: Array<{ id: string; name: string }> } | null>(null);
  const [documentStatus, setDocumentStatus] = useState<{
    canGenerate: boolean;
    missingFields: string[];
    outputWarnings?: string[];
  }>({ canGenerate: true, missingFields: [] });

  // Şablonları ve belge durumunu yükle
  useEffect(() => {
    setDebtorChoice(null);
    loadTemplates();
    checkDocumentStatus();
  }, [caseId]);

  const checkDocumentStatus = async () => {
    setTextPending(false);
    try {
      const token = localStorage.getItem('token');
      // Basit bir test - takip talebi oluşturulabilir mi?
      const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/takip-talebi/case/${caseId}`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.onayBekleyenMetinler?.length) setTextPending(true);
        setDocumentStatus({
          canGenerate: false,
          missingFields: [errorData.message || 'Belge oluşturulamıyor'],
        });
        setError(errorData.message || 'Belge oluşturulamıyor');
      } else {
        const { addressWarnings = [], pathWarnings = [] } = await response.json().catch(() => ({}));
        setDocumentStatus({ canGenerate: true, missingFields: [], outputWarnings: [...pathWarnings, ...addressWarnings] });
        setError(null);
      }
    } catch (err: any) {
      console.error('Belge durumu kontrol hatası:', err);
      // WSMR-A3g: sessiz yutma YOK — merkezi reporter'a bildirilir.
      reportClientError({
        level: "WARN",
        message: "okuma hatasi: DocumentGenerator",
        metadata: { safeErrorCode: "READ_FAILED" },
      });
      setDocumentStatus({
        canGenerate: false,
        missingFields: ['API bağlantı hatası'],
      });
    }
  };

  const loadTemplates = async () => {
    try {
      setLoading(true);
      const response = await api.get(
        `/documents/case/${caseId}/available-templates`
      );
      setTemplates(response.data);
    } catch (err) {
      console.error("Şablonlar yüklenemedi:", err);
      // WSMR-A3g: sessiz yutma YOK — merkezi reporter'a bildirilir.
      reportClientError({
        level: "WARN",
        message: "okuma hatasi: DocumentGenerator",
        metadata: { safeErrorCode: "READ_FAILED" },
      });
      // Fallback: statik liste
      setTemplates([
        {
          id: "1",
          code: "TAKIP_TALEBI_GENEL",
          name: "Takip Talebi - Genel",
          title: "İLAMLI İCRA TAKİP TALEBİ",
          category: "TAKIP_TALEBI",
          subCategory: "GENEL",
          iikMaddesi: "İİK m.4",
          isRecommended: subCategory === "GENEL",
        },
        {
          id: "2",
          code: "TAKIP_TALEBI_NAFAKA",
          name: "Takip Talebi - Nafaka",
          title: "İLAMLI İCRA TAKİP TALEBİ (NAFAKA)",
          category: "TAKIP_TALEBI",
          subCategory: "NAFAKA",
          iikMaddesi: "İİK m.4",
          isRecommended: subCategory === "NAFAKA",
        },
        {
          id: "3",
          code: "TAKIP_TALEBI_DOVIZ",
          name: "Takip Talebi - Döviz",
          title: "İLAMLI İCRA TAKİP TALEBİ (DÖVİZ)",
          category: "TAKIP_TALEBI",
          subCategory: "DOVIZ",
          iikMaddesi: "İİK m.4",
          isRecommended: currency !== "TRY",
        },
        {
          id: "4",
          code: "ODEME_EMRI_GENEL",
          name: "Ödeme Emri - Genel",
          title: "ÖDEME EMRİ",
          category: "ODEME_EMRI",
          subCategory: "GENEL",
          iikMaddesi: "İİK m.60",
          isRecommended: true,
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  /** Şablondan belge üretir ve önizlemede gösterir; sunucu borçlu seçimi isterse seçenekleri açar. */
  const showTemplate = async (templateCode: string, caseDebtorId?: string): Promise<boolean> => {
    setGenerating(true);
    setError(null);
    setDebtorChoice(null);
    try {
      const response = await api.get(
        `/documents/case/${caseId}/generate/${templateCode}${caseDebtorId ? `?caseDebtorId=${encodeURIComponent(caseDebtorId)}` : ""}`
      );
      setPreviewContent(response.data.content);
      setPreviewTextNotice(response.data.officialText?.message ?? null);
      setPreviewTitle(response.data.title);
      return true;
    } catch (err: any) {
      if (err.body?.code === "BORCLU_SECILMEDI" && err.body.borclular?.length) {
        setDebtorChoice({ templateCode, debtors: err.body.borclular });
      } else {
        setError(err.message || "Belge oluşturulurken hata oluştu");
      }
      return false;
    } finally {
      setGenerating(false);
    }
  };

  const handlePreview = (templateCode: string) => showTemplate(templateCode);

  const handleGenerate = async () => {
    if (!selectedTemplate) return;
    const shown = await showTemplate(selectedTemplate);
    // 4. madde talebi oluşturulduysa flag'i güncelle
    if (shown && selectedTemplate.startsWith("TAKIP_TALEBI")) {
      onArticle4Change(true);
    }
  };

  const handleDownload = () => {
    if (!previewContent) return;

    // HTML olarak indir
    const blob = new Blob(
      [
        `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>${previewTitle}</title>
  <style>
    body { font-family: 'Times New Roman', serif; padding: 40px; line-height: 1.6; }
    pre { white-space: pre-wrap; font-family: inherit; }
  </style>
</head>
<body>
<pre>${previewContent}</pre>
</body>
</html>`,
      ],
      { type: "text/html" }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${previewTitle.replace(/\s+/g, "_")}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // PDF İndir
  const handleDownloadPdf = async (docType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi') => {
    setDownloading('pdf');
    setError(null);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/case/${caseId}/pdf?type=${docType}`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.onayBekleyenMetinler?.length) setTextPending(true);
        throw new Error(errorData.message || `PDF indirilemedi (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${docType}-${caseId}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      console.error('PDF indirme hatası:', err);
      // WSMR-A3g: sessiz yutma YOK — merkezi reporter'a bildirilir.
      reportClientError({
        level: "WARN",
        message: "okuma hatasi: DocumentGenerator",
        metadata: { safeErrorCode: "READ_FAILED" },
      });
      setError(err.message || 'PDF indirme hatası');
    } finally {
      setDownloading(null);
    }
  };

  // Word İndir
  const handleDownloadWord = async (docType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi') => {
    setDownloading('word');
    setError(null);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/case/${caseId}/word?type=${docType}`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.onayBekleyenMetinler?.length) setTextPending(true);
        throw new Error(errorData.message || `Word indirilemedi (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${docType}-${caseId}.docx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      console.error('Word indirme hatası:', err);
      // WSMR-A3g: sessiz yutma YOK — merkezi reporter'a bildirilir.
      reportClientError({
        level: "WARN",
        message: "okuma hatasi: DocumentGenerator",
        metadata: { safeErrorCode: "READ_FAILED" },
      });
      setError(err.message || 'Word indirme hatası');
    } finally {
      setDownloading(null);
    }
  };

  // UDF Oluştur (UYAP için)
  const handleGenerateUdf = async (docType: 'takip-talebi' | 'odeme-emri' | 'icra-emri' = 'takip-talebi') => {
    setDownloading('udf');
    setError(null);
    try {
      const token = localStorage.getItem('token');
      const response = await fetch(`${resolveApiBaseUrl()}/api/template-engine/case/${caseId}/udf/download?type=${docType}`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.onayBekleyenMetinler?.length) setTextPending(true);
        throw new Error(errorData.message || `UDF oluşturulamadı (${response.status})`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${docType}-${caseId}.udf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      console.error('UDF oluşturma hatası:', err);
      // WSMR-A3g: sessiz yutma YOK — merkezi reporter'a bildirilir.
      reportClientError({
        level: "WARN",
        message: "okuma hatasi: DocumentGenerator",
        metadata: { safeErrorCode: "READ_FAILED" },
      });
      setError(err.message || 'UDF oluşturma hatası');
    } finally {
      setDownloading(null);
    }
  };

  // Kategoriye göre grupla
  const groupedTemplates = templates.reduce(
    (acc, t) => {
      const cat = t.category;
      if (!acc[cat]) acc[cat] = [];
      acc[cat].push(t);
      return acc;
    },
    {} as Record<string, DocumentTemplate[]>
  );

  const categoryLabels: Record<string, string> = {
    TAKIP_TALEBI: "Takip Talebi (4. Madde)",
    ODEME_EMRI: "Ödeme Emri",
    HACIZ_MUZEKKERESI: "Haciz Müzekkeresi",
    SATIS_ILANI: "Satış İlanı",
    REDDIYAT: "Reddiyat Yazısı",
    MTS_DONUS: "MTS Geri Dönüş",
    DIGER: "Diğer",
  };

  return (
    <div className="bg-white rounded-xl border p-4">
      <h3 className="font-semibold flex items-center gap-2 mb-4">
        <FileText className="h-5 w-5 text-primary" />
        Belge Üretimi
      </h3>

      {/* 4. Madde Durumu */}
      <div
        className={`p-3 rounded-lg mb-4 ${hasArticle4Request ? "bg-green-50" : "bg-amber-50"}`}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {hasArticle4Request ? (
              <Check className="h-5 w-5 text-green-600" />
            ) : (
              <AlertCircle className="h-5 w-5 text-amber-600" />
            )}
            <span
              className={`text-sm font-medium ${hasArticle4Request ? "text-green-700" : "text-amber-700"}`}
            >
              {hasArticle4Request
                ? "4. Madde Talebi Mevcut"
                : "4. Madde Talebi Gerekli"}
            </span>
          </div>
        </div>
      </div>

      {/* Belge Durumu Uyarısı */}
      {!documentStatus.canGenerate && documentStatus.missingFields.length > 0 && (
        <div className="bg-red-50 text-red-700 p-3 rounded-lg mb-4 text-sm">
          <div className="flex items-start gap-2">
            <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
            <div>
              <p className="font-medium">Belge oluşturulamıyor</p>
              <ul className="mt-1 text-xs space-y-0.5">
                {documentStatus.missingFields.map((field, idx) => (
                  <li key={idx}>• {field}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      <AddressWarningList warnings={documentStatus.outputWarnings} />

      {textPending && <PendingTextPreview key={caseId} caseId={caseId} initiallyOpen />}

      {error && !documentStatus.missingFields.includes(error) && (
        <div className="bg-red-50 text-red-700 p-3 rounded-lg mb-4 text-sm flex items-center gap-2">
          <AlertCircle className="h-4 w-4 flex-shrink-0" />
          <span>{error}</span>
          <button 
            onClick={() => setError(null)} 
            className="ml-auto text-red-500 hover:text-red-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
        </div>
      ) : (
        <>
          {/* Şablon Listesi */}
          <div className="space-y-4 mb-4">
            {Object.entries(groupedTemplates).map(([category, temps]) => (
              <div key={category}>
                <h4 className="text-sm font-medium text-muted-foreground mb-2">
                  {categoryLabels[category] || category}
                </h4>
                <div className="space-y-2">
                  {temps.map((template) => {
                    const isSelected = selectedTemplate === template.code;
                    const isOdemeEmri = template.category === "ODEME_EMRI";
                    const isDisabled = isOdemeEmri && !hasArticle4Request;

                    return (
                      <div
                        key={template.code}
                        className={`flex items-center justify-between p-3 border rounded-lg transition-colors ${
                          isDisabled
                            ? "opacity-50 cursor-not-allowed bg-gray-50"
                            : isSelected
                              ? "border-primary bg-primary/5"
                              : "hover:bg-gray-50 cursor-pointer"
                        }`}
                        onClick={() =>
                          !isDisabled && setSelectedTemplate(template.code)
                        }
                      >
                        <div className="flex items-center gap-3">
                          <input
                            type="radio"
                            name="template"
                            checked={isSelected}
                            disabled={isDisabled}
                            onChange={() => {}}
                            className="h-4 w-4"
                          />
                          <div>
                            <span
                              className={`text-sm ${isSelected ? "font-medium" : ""}`}
                            >
                              {template.name}
                            </span>
                            {template.isRecommended && (
                              <span className="ml-2 text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded">
                                Önerilen
                              </span>
                            )}
                            {template.iikMaddesi && (
                              <span className="ml-2 text-xs text-muted-foreground">
                                ({template.iikMaddesi})
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handlePreview(template.code);
                          }}
                          disabled={isDisabled}
                          className="text-muted-foreground hover:text-foreground p-1"
                          title="Önizle"
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>

          {debtorChoice && (
            <DocumentSubjectChoice
              question="Dosyada birden çok borçlu var. Belge hangi borçlu için hazırlansın?"
              options={debtorChoice.debtors.map(({ id, name }) => ({ id, label: name }))}
              disabled={generating}
              onChoose={(id) => showTemplate(debtorChoice.templateCode, id)}
            />
          )}

          {/* Üret Butonu */}
          <button
            onClick={handleGenerate}
            disabled={!selectedTemplate || generating}
            className={`w-full py-2.5 rounded-lg flex items-center justify-center gap-2 transition-colors ${
              !selectedTemplate || generating
                ? "bg-gray-100 text-gray-400 cursor-not-allowed"
                : "bg-primary text-white hover:bg-primary/90"
            }`}
          >
            {generating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Oluşturuluyor...
              </>
            ) : (
              <>
                <Eye className="h-4 w-4" />
                Önizle
              </>
            )}
          </button>

          {/* Hızlı İndirme Butonları */}
          <div className="mt-4 pt-4 border-t">
            <h4 className="text-sm font-medium text-muted-foreground mb-3">Hızlı İndirme</h4>
            <div className="grid grid-cols-3 gap-2">
              <button
                onClick={() => handleDownloadPdf('takip-talebi')}
                disabled={downloading !== null}
                className="flex flex-col items-center gap-1 p-3 border rounded-lg hover:bg-gray-50 disabled:opacity-50 transition-colors"
              >
                <FileDown className="h-5 w-5 text-red-600" />
                <span className="text-xs font-medium">{downloading === 'pdf' ? 'İndiriliyor...' : 'PDF'}</span>
              </button>
              <button
                onClick={() => handleDownloadWord('takip-talebi')}
                disabled={downloading !== null}
                className="flex flex-col items-center gap-1 p-3 border rounded-lg hover:bg-gray-50 disabled:opacity-50 transition-colors"
              >
                <Download className="h-5 w-5 text-blue-600" />
                <span className="text-xs font-medium">{downloading === 'word' ? 'İndiriliyor...' : 'Word'}</span>
              </button>
              <button
                onClick={() => handleGenerateUdf('takip-talebi')}
                disabled={downloading !== null}
                className="flex flex-col items-center gap-1 p-3 border rounded-lg hover:bg-gray-50 disabled:opacity-50 transition-colors"
                title="UYAP'a gönderim için UDF formatı"
              >
                <Send className="h-5 w-5 text-purple-600" />
                <span className="text-xs font-medium">{downloading === 'udf' ? 'Oluşturuluyor...' : 'UDF'}</span>
              </button>
            </div>
            <p className="text-[10px] text-muted-foreground mt-2 text-center">
              UDF: UYAP'a gönderim formatı
            </p>
          </div>
        </>
      )}

      <SavedCaseDocuments caseId={caseId} />

      {/* Önizleme Modal */}
      {previewContent && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-[600px] max-w-[90vw] h-[90vh] flex flex-col shadow-2xl">
            <div className="flex items-center justify-between p-4 border-b flex-shrink-0">
              <h3 className="font-semibold">{previewTitle}</h3>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleDownload}
                  className="px-3 py-1.5 bg-primary text-white rounded-lg text-sm flex items-center gap-1"
                >
                  <Download className="h-4 w-4" />
                  İndir
                </button>
                <button
                  onClick={() => setPreviewContent(null)}
                  className="p-1 hover:bg-gray-100 rounded"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>
            {previewTextNotice && (
              <p role="note" className="px-4 py-2 border-b bg-amber-50 text-sm text-amber-800 flex-shrink-0">
                {previewTextNotice}
              </p>
            )}
            <div className="p-6 overflow-y-auto flex-1 bg-gray-50">
              <div className="bg-white border shadow-sm rounded p-6 min-h-full">
                <pre className="whitespace-pre-wrap font-serif text-sm leading-relaxed">
                  {previewContent}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
