"use client";

import { useState, useEffect, useRef } from "react";
import { X, Plus, Trash2, Send, Loader2, Package, AlertCircle, CheckCircle } from "lucide-react";
import { api, ExpenseItem } from "@/lib/api";
import { COST_PACKAGE_SUGGESTION_STALE, type CostPackageNotice, notCalculableLabels, type CostPackageIncompleteSuggestion } from "@/lib/cost-package-suggestion";
import { expenseSendRequestFailed, interpretExpenseSendResponse, type ExpenseSendUiState } from "@/lib/expense-send-result";
import { createIdempotencyKey } from "@/lib/idempotency-key";
import { toActionError } from "@/lib/action-error";
import { resolveMoneyInput } from "@/lib/money-input";

interface ExpenseRequestModalProps {
  isOpen: boolean;
  onClose: () => void;
  caseId: string;
  clientId: string;
  clientName: string;
  targetClients: ReadonlyArray<{ clientId: string; name: string }>;
  caseFileNumber: string;
  executionFileNumber?: string;
  onSuccess?: () => void;
  // Yeni: Otomatik paket seçimi için
  initialPackageCode?: string;
  expenseRequestId?: string; // Mevcut talep düzenleme için
}

interface CostPackage {
  code: string;
  name: string;
  description?: string;
  items: Array<{
    itemCode: string;
    label: string;
    /** Resmî kalemde boştur: tutar yılın tarifesinden hesaplanır. */
    defaultAmount: number | null;
    isEditable: boolean;
  }>;
}

interface ComputedItem {
  itemCode: string;
  label: string;
  suggestedAmount: number;
  finalAmount: number;
  isEditable: boolean;
  wasOverridden?: boolean;
  /** Kullanıcının yazdığı ham metin; dokunulmamış kalemde yoktur (sunucunun önerdiği tutar aynen geçerlidir). */
  amountText?: string;
}

/** Elle giriş kalemi: `amountText` ekranda görünen ham metindir; `amount` yalnız çözülebilen metinden doldurulur. */
type ManualItem = ExpenseItem & { amountText: string };

/** Satırın altında gösterilecek ret nedeni. Elle girişte henüz yazılmamış alan uyarı vermez; gönderimde ayrıca denetlenir. */
const manualAmountError = (item: ManualItem): string | null => {
  const resolved = resolveMoneyInput(item.amountText);
  return resolved.ok || resolved.reason === "EMPTY" ? null : resolved.message;
};
/** Paket kaleminde 0 yalnız açıkça yazılırsa geçerlidir; boşaltılan alan 0 sayılmaz. */
const packageAmountError = (item: ComputedItem): string | null => {
  if (item.amountText === undefined) return null;
  const resolved = resolveMoneyInput(item.amountText, { allowZero: true });
  return resolved.ok ? null : resolved.message;
};

// W4 D1: masraf türleri API-authoritative kanonik katalogtan yüklenir (tek kaynak);
// web İKİNCİ bağımsız sabit liste TAŞIMAZ. Katalog yüklenemezse manuel ekleme fail-closed kapanır.
type ExpenseCatalogEntry = { value: string; label: string; manualDescriptionRequired: boolean };

/** Sunucu, kapalı / arşivdeki dosyada gerekçesiz talebi bu kodla reddeder; hiçbir kayıt oluşmaz (FINAL R03 K-EK-07). */
const CLOSED_CASE_REASON_REQUIRED = "EXPENSE_CLOSED_CASE_REASON_REQUIRED";

export function ExpenseRequestModal({
  isOpen,
  onClose,
  caseId,
  clientId,
  clientName,
  targetClients,
  caseFileNumber,
  executionFileNumber,
  onSuccess,
  initialPackageCode,
  expenseRequestId,
}: ExpenseRequestModalProps) {
  const [selectedClientId, setSelectedClientId] = useState('');
  const target = targetClients.find(row => row.clientId === selectedClientId);
  useEffect(() => {
    setSelectedClientId(clientId || (targetClients.length === 1 ? targetClients[0].clientId : ''));
    createdRequestRef.current = null;
    setCreatedRequestId(null);
    setSendState(null);
    setClosedCaseWarning(null);
    setClosedCaseReason("");
  }, [caseId, clientId, isOpen]);
  // Paket modu vs manuel mod
  const [mode, setMode] = useState<"package" | "manual">(initialPackageCode ? "package" : "manual");
  const [packages, setPackages] = useState<CostPackage[]>([]);
  const [selectedPackage, setSelectedPackage] = useState<string>(initialPackageCode || "");
  const [computedItems, setComputedItems] = useState<ComputedItem[]>([]);
  // Dövizli / karma dosyada oranlı kalem hesaplanamaz: sunucu o kalem için tutar üretmez ve nedeni bildirir
  const [incompleteSuggestion, setIncompleteSuggestion] = useState<CostPackageIncompleteSuggestion | null>(null);
  const [packageNotices, setPackageNotices] = useState<CostPackageNotice[]>([]);
  const [loadingPackages, setLoadingPackages] = useState(false);
  const [computingItems, setComputingItems] = useState(false);

  // Manuel mod için eski state
  const [items, setItems] = useState<ManualItem[]>([
    { type: "TEBLIGAT_GIDERI", description: "Tebligat gönderim gideri", amount: 0, amountText: "" },
  ]);
  // W4 D1: kanonik katalog (API'den)
  const [expenseTypes, setExpenseTypes] = useState<ExpenseCatalogEntry[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [dueDate, setDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [loading, setSaving] = useState(false);
  const [sendAfterCreate, setSendAfterCreate] = useState(false);
  const [paidByLawyer, setPaidByLawyer] = useState(false); // Avukat kendisi karşıladı
  // "Oluştur ve Gönder": talep BİR KEZ oluşturulur; gönderim başarısız / belirsiz olsa da talep kaybolmaz ve yeniden deneme
  // AYNI talep üzerinden yapılır (ikinci talep oluşturulmaz). Ref'ler çift tıklama / hızlı ardışık tıklamada state'ten önce okunur.
  const createdRequestRef = useRef<string | null>(null);
  const submittingRef = useRef(false);
  const [createdRequestId, setCreatedRequestId] = useState<string | null>(null);
  const [sendState, setSendState] = useState<ExpenseSendUiState | null>(null);
  // Kapalı dosya uyarısı (metin sunucudan) ve zorunlu gerekçe. Reddedilen istek kayıt yazmadığı için gerekçeli istek AYNI istek
  // anahtarıyla gider; gerekçe bu yüzden form imzasına girmez.
  const [closedCaseWarning, setClosedCaseWarning] = useState<string | null>(null);
  const [closedCaseReason, setClosedCaseReason] = useState("");

  // Paketleri yükle
  useEffect(() => {
    if (isOpen) {
      loadPackages();
      // Varsayılan son ödeme tarihi (7 gün sonra)
      const defaultDate = new Date();
      defaultDate.setDate(defaultDate.getDate() + 7);
      setDueDate(defaultDate.toISOString().split("T")[0]);
      // W4 D1: kanonik katalog API'den yüklenir (fail-closed: yüklenemezse manuel ekleme kapalı)
      api.getExpenseCatalog()
        .then((rows) => {
          setExpenseTypes((rows || []).map((r) => ({ value: r.code, label: r.officeLabel, manualDescriptionRequired: r.manualDescriptionRequired })));
          setCatalogError(false);
        })
        .catch(() => { setExpenseTypes([]); setCatalogError(true); });
    }
  }, [isOpen]);

  // Paket seçildiğinde hesapla
  useEffect(() => {
    if (selectedPackage && mode === "package") {
      computePackageItems(selectedPackage);
    }
  }, [selectedPackage, mode]);

  const loadPackages = async () => {
    setLoadingPackages(true);
    try {
      console.log('Loading cost packages...');
      const data = await api.getCostPackages();
      console.log('Loaded packages:', data);
      setPackages(data || []);
      
      // initialPackageCode varsa otomatik seç
      if (initialPackageCode) {
        setSelectedPackage(initialPackageCode);
        setMode("package");
      }
    } catch (error: any) {
      console.error("Paketler yüklenemedi:", error);
      alert(`Paket yükleme hatası: ${error.message || 'Bilinmeyen hata'}`);
    } finally {
      setLoadingPackages(false);
    }
  };

  const computePackageItems = async (packageCode: string) => {
    setComputingItems(true);
    // Önceki paketin kalemleri ve eksik öneri durumu, yeni paketin sonucu gibi ekranda / kayıtta kalmasın
    setComputedItems([]);
    setIncompleteSuggestion(null);
    setPackageNotices([]);
    try {
      console.log('Computing expense for caseId:', caseId, 'packageCode:', packageCode);
      const result = await api.computeExpenseRequest(caseId, packageCode, { acceptIncomplete: true });
      console.log('Compute result:', result);
      setComputedItems(result.items.map((item: any) => ({
        ...item,
        wasOverridden: false,
      })));
      setIncompleteSuggestion(result.incompleteSuggestion ?? null);
      setPackageNotices(result.notices ?? []);
    } catch (error: any) {
      console.error("Masraf hesaplanamadı:", error);
      alert(`Masraf hesaplama hatası: ${error.message || 'Bilinmeyen hata'}`);
    } finally {
      setComputingItems(false);
    }
  };

  const updateComputedItem = (index: number, amountText: string) => {
    const newItems = [...computedItems];
    const item = newItems[index];
    if (item.isEditable) {
      item.amountText = amountText;
      const resolved = resolveMoneyInput(amountText, { allowZero: true });
      // Okunamayan metin tutarı DEĞİŞTİRMEZ ve 0 yapmaz: neden satırda yazılır, toplam gösterilmez, kayıt kapanır.
      if (resolved.ok) {
        item.finalAmount = Number(resolved.amount);
        item.wasOverridden = item.finalAmount !== item.suggestedAmount;
      }
    }
    setComputedItems(newItems);
  };

  // Manuel mod fonksiyonları
  const addItem = () => {
    setItems([...items, { type: "DIGER", description: "", amount: 0, amountText: "" }]);
  };

  const removeItem = (index: number) => {
    if (items.length > 1) {
      setItems(items.filter((_, i) => i !== index));
    }
  };

  const updateItem = (index: number, field: keyof ExpenseItem, value: string | number) => {
    const newItems = [...items];
    if (field === "type") {
      newItems[index].type = value as string;
      const typeLabel = expenseTypes.find((t) => t.value === value)?.label || "";
      newItems[index].description = typeLabel;
    } else if (field === "amount") {
      const resolved = resolveMoneyInput(String(value));
      newItems[index].amountText = String(value);
      newItems[index].amount = resolved.ok ? Number(resolved.amount) : 0; // okunamayan tutarla kayıt kapalıdır (invalidAmount)
    } else {
      newItems[index].description = value as string;
    }
    setItems(newItems);
  };

  // Toplam hesaplama
  const totalAmount = mode === "package"
    ? computedItems.reduce((sum, item) => sum + item.finalAmount, 0)
    : items.reduce((sum, item) => sum + item.amount, 0);

  // Okunamayan tutar varken toplam gösterilmez ve talep oluşturulmaz (geçersiz giriş 0 sayılmaz).
  const invalidAmount = mode === "package"
    ? computedItems.some((item) => packageAmountError(item) !== null)
    : items.some((item) => manualAmountError(item) !== null);

  const totalSuggested = mode === "package"
    ? computedItems.reduce((sum, item) => sum + item.suggestedAmount, 0)
    : 0;

  // Paket önerisi eksikse (hesaplanamayan kalem var) eldeki kalemlerin toplamı paket toplamı DEĞİLDİR: toplam diye
  // gösterilmez ve bu paketten talep oluşturulmaz (eksik tutar 0 sayılmaz, kalem sessizce atlanmaz).
  const packageIncomplete = mode === "package" && incompleteSuggestion !== null;

  // E-posta gönderimi yalnız ELLE kipte yapılır. Owner kararı 27.12.2026, soru 4 (satır 31): hazır paketle açılan talebin müvekkile
  // e-postayla gönderilmesi onaylanmadı; kutu paket kipinde kapalı ve nedeni yazılıdır. Sunucu da aynı talebi göndermez.
  const willSend = mode === "manual" && !paidByLawyer && sendAfterCreate;

  // İSTEK ANAHTARI (F06 R03 PR-1): oluşturma isteği kullanıcı işlemi başına TEK anahtar taşır. Anahtar form açılışında
  // üretilir; yanıt kaybında / yeniden denemede AYNI anahtar gider (sunucu tek talep döndürür). Form içeriği değişince ya da
  // talep oluştuktan sonra form sıfırlanınca yeni işlem başlar ve anahtar yenilenir. Güvenli entropi yoksa anahtar üretilmez;
  // gönderimde hata görünür olur ve istek başlatılmaz.
  const createKeyRef = useRef<string | null>(null);
  const createSignature = JSON.stringify([
    caseId, mode, selectedClientId, dueDate, notes, paidByLawyer,
    mode === "package"
      ? [selectedPackage, computedItems.map((item) => [item.itemCode, item.label, item.suggestedAmount, item.finalAmount, packageAmountError(item) && item.amountText])]
      : items.map((item) => [item.type, item.description, item.amount, manualAmountError(item) && item.amountText]),
  ]);
  // Anahtar İÇERİĞE bağlıdır, pencerenin açık olmasına değil: yanıtı kaybolan istekten sonra pencere kapatılıp aynı içerikle
  // yeniden açılırsa AYNI anahtar gider (sunucu mevcut talebi döndürür). Yeni anahtar yalnız içerik değişince ya da talep
  // oluşup form sıfırlanınca (resetForm) üretilir.
  useEffect(() => {
    try {
      createKeyRef.current = createIdempotencyKey("expense-request");
    } catch {
      createKeyRef.current = null;
    }
  }, [createSignature]);

  const resetForm = () => {
    setItems([{ type: "TEBLIGAT_GIDERI", description: "Tebligat gönderim gideri", amount: 0, amountText: "" }]);
    setComputedItems([]);
    setIncompleteSuggestion(null);
    setPackageNotices([]);
    setSelectedPackage("");
    setNotes("");
    setSendAfterCreate(false);
    setPaidByLawyer(false);
    createdRequestRef.current = null;
    createKeyRef.current = null; // başarıdan sonra: bir sonraki talep yeni işlem, yeni anahtar
    setCreatedRequestId(null);
    setSendState(null);
    setClosedCaseWarning(null);
    setClosedCaseReason("");
  };

  // Talep oluşturulduysa pencere kapanırken form sıfırlanır (bir sonraki açılış eski talebin sonucunu göstermesin) ve dosya
  // verisi yenilenir; oluşturulmadıysa eskisi gibi yalnız kapanır. Yenileme (onSuccess) KAPANIŞTA yapılır: sayfa dosya verisini
  // yeniden yüklerken pencereyi yeniden kurabildiği için (ölçüldü: gönderim sonucu kayboluyordu) açıkken çağrılmaz.
  // Gönderim denenirken pencere kapanmaz (sonuç kaybolur / kapalı pencerede dolar). Yeniden denenebilir başarısızlık gösterilirken
  // kapatmak talebin kimliğini atar: o talep başka ekrandan gönderilemediği için kullanıcı onaylar.
  const retryPending = createdRequestId !== null && sendState !== null && sendState.kind !== "accepted" && sendState.retryable;
  const closedCaseReasonNeeded = createdRequestId === null && closedCaseWarning !== null;
  const handleClose = () => {
    if (submittingRef.current) return;
    if (retryPending && !window.confirm("Bu talep için e-posta gönderilemedi. Pencereyi kapatırsanız aynı talep buradan yeniden gönderilemez. Kapatılsın mı?")) return;
    if (createdRequestRef.current !== null) {
      resetForm();
      onSuccess?.();
    }
    onClose();
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return; // çift tıklama / eşzamanlı istek: ikinci talep ya da ikinci gönderim yok

    if (createdRequestRef.current === null) {
      if (!target) {
        alert('Masraf talebi için dosyaya bağlı uygun hedef müvekkili seçin.');
        return;
      }
      if (invalidAmount) return; // neden ilgili satırda yazılıdır
      if (mode === "manual" && items.some((item) => !item.description || item.amount <= 0)) {
        alert("Lütfen tüm kalemleri doldurun");
        return;
      }

      if (mode === "package" && computedItems.length === 0) {
        alert("Lütfen bir paket seçin");
        return;
      }
    }

    submittingRef.current = true;
    setSaving(true);
    try {
      let requestId = createdRequestRef.current;

      if (requestId === null) {
        // Aynı form içeriğinin yeniden denemesi aynı anahtarı gönderir (yanıt kaybolduysa sunucu mevcut talebi döndürür).
        const idempotencyKey = createKeyRef.current ?? (createKeyRef.current = createIdempotencyKey("expense-request"));
        const closedCase = closedCaseReasonNeeded ? { closedCaseReason: closedCaseReason.trim() } : {};
        let request;
        if (mode === "package") {
          // Paket modunda - yeni API kullan
          request = await api.createExpenseRequestFromPackage({
            caseId,
            clientId: selectedClientId,
            packageCode: selectedPackage,
            items: computedItems.map(item => ({
              itemCode: item.itemCode,
              label: item.label,
              suggestedAmount: item.suggestedAmount,
              finalAmount: item.finalAmount,
              wasOverridden: item.wasOverridden,
            })),
            dueDate: dueDate || undefined,
            notes: paidByLawyer 
              ? `${notes ? notes + '\n' : ''}[Avukat tarafından karşılandı - Müvekkilden tahsil edilecek]`
              : notes || undefined,
            // Gönderim bu çağrıda DEĞİL, aşağıda gerçek gönderim ucuyla yapılır (sonucu pencerede gösterilir)
            sendEmail: false,
            paidByLawyer, // Avukat karşıladı flag'i
            idempotencyKey,
            ...closedCase,
          });
        } else {
          // Manuel mod - eski API
          request = await api.createExpenseRequest({
            caseId,
            clientId: selectedClientId,
            items: items.map(({ type, description, amount }) => ({ type, description, amount })),
            dueDate: dueDate || undefined,
            notes: paidByLawyer 
              ? `${notes ? notes + '\n' : ''}[Avukat tarafından karşılandı - Müvekkilden tahsil edilecek]`
              : notes || undefined,
            paidByLawyer, // Avukat karşıladı flag'i
            idempotencyKey,
            ...closedCase,
          });
        }
        requestId = request?.id ?? null;
        if (requestId !== null) {
          createdRequestRef.current = requestId;
          setCreatedRequestId(requestId);
        }
      }

      if (willSend && requestId) {
        setSendState(null);
        try {
          // Gerçek gönderim: sonuç (kabul / neden / belirsiz) yanıttan okunur — HTTP 201 başarı DEMEK DEĞİLDİR
          setSendState(interpretExpenseSendResponse(await api.sendExpenseEmail(requestId)));
        } catch (error) {
          setSendState(expenseSendRequestFailed(error));
        }
        return; // pencere açık kalır ve sonucu gösterir
      }

      resetForm();
      onSuccess?.();
      onClose();
    } catch (error: any) {
      const failure = toActionError(error, "Masraf talebi oluşturulamadı");
      if (failure.code === CLOSED_CASE_REASON_REQUIRED) setClosedCaseWarning(failure.message);
      else {
        alert(error.message || "Masraf talebi oluşturulamadı");
        // Pencere eski yılın tarifesiyle açılmış: eski tutarlar ekranda kalmaz, öneri yeniden alınır; kaydı kullanıcı yeniden başlatır.
        if (failure.code === COST_PACKAGE_SUGGESTION_STALE) await computePackageItems(selectedPackage);
      }
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const selectedPkg = packages.find(p => p.code === selectedPackage);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/40" onClick={handleClose} />
      <div className="relative bg-white rounded-xl shadow-2xl w-full max-w-lg mx-4 max-h-[90vh] overflow-hidden flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b bg-gradient-to-r from-amber-50 to-orange-50">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-gray-900">Masraf Talebi Oluştur</h2>
              <p className="text-sm text-gray-500 mt-0.5">
                {target?.name || clientName} • {executionFileNumber || caseFileNumber}
              </p>
            </div>
            <button type="button" aria-label="Pencereyi kapat" onClick={handleClose} className="p-1.5 hover:bg-gray-100 rounded-lg">
              <X className="h-5 w-5 text-gray-500" />
            </button>
          </div>
          
          {/* Kaynak Etiketi */}
          {mode === "package" && selectedPkg && (
            <div className="mt-2 flex items-center gap-2 text-xs text-amber-700 bg-amber-100 px-2 py-1 rounded">
              <Package className="h-3.5 w-3.5" />
              Kaynak: {selectedPkg.name} (Otomatik)
            </div>
          )}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {/* Talep oluşturulduktan sonra alanlar kilitlenir: yeniden deneme AYNI talebi kullanır, formdaki değer o talebe yansımaz */}
          {/* İstek sürerken de kilitlidir: uçuştaki isteğin içeriği değişirse anahtar yenilenir ve yanıt kaybında ikinci talep yazılabilirdi */}
          <fieldset disabled={createdRequestId !== null || loading} className="space-y-4 min-w-0">
          <div>
            <label htmlFor="expense-target" className="block text-sm font-medium">Masraf hedefi</label>
            <select id="expense-target" value={target ? selectedClientId : ''} onChange={event => setSelectedClientId(event.target.value)} className="w-full border rounded px-3 py-2">
              <option value="">Hedef müvekkili seçin</option>
              {targetClients.map(row => <option key={row.clientId} value={row.clientId}>{row.name}</option>)}
            </select>
            {!target && <p role="status" className="text-sm text-amber-700">{targetClients.length ? 'Masraf talebi için hedef müvekkili seçin.' : 'Dosyaya bağlı uygun alacaklı yok; masraf talebi oluşturulamaz.'}</p>}
          </div>
          {/* Mod Seçimi */}
          <div className="flex gap-2">
            <button
              onClick={() => setMode("package")}
              className={`flex-1 py-2 px-3 text-sm rounded-lg border transition-colors ${
                mode === "package"
                  ? "bg-amber-50 border-amber-300 text-amber-800"
                  : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
              }`}
            >
              <Package className="h-4 w-4 inline mr-1.5" />
              Paket Seç
            </button>
            <button
              onClick={() => setMode("manual")}
              className={`flex-1 py-2 px-3 text-sm rounded-lg border transition-colors ${
                mode === "manual"
                  ? "bg-amber-50 border-amber-300 text-amber-800"
                  : "bg-white border-gray-200 text-gray-600 hover:bg-gray-50"
              }`}
            >
              <Plus className="h-4 w-4 inline mr-1.5" />
              Manuel Giriş
            </button>
          </div>

          {/* Paket Modu */}
          {mode === "package" && (
            <>
              {/* Paket Seçimi */}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Masraf Paketi</label>
                <select
                  aria-label="Masraf Paketi"
                  value={selectedPackage}
                  onChange={(e) => setSelectedPackage(e.target.value)}
                  disabled={loadingPackages}
                  className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-amber-200 focus:border-amber-400"
                >
                  <option value="">Paket seçin...</option>
                  {packages.map((pkg) => (
                    <option key={pkg.code} value={pkg.code}>
                      {pkg.name}
                    </option>
                  ))}
                </select>
                {selectedPkg?.description && (
                  <p className="text-xs text-gray-500 mt-1">{selectedPkg.description}</p>
                )}
              </div>

              {/* Hesaplanan Kalemler */}
              {computingItems ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="h-6 w-6 animate-spin text-amber-500" />
                  <span className="ml-2 text-sm text-gray-500">Hesaplanıyor...</span>
                </div>
              ) : computedItems.length > 0 || incompleteSuggestion ? (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Masraf Kalemleri</label>
                  <div className="space-y-2">
                    {computedItems.map((item, index) => (
                      <div key={item.itemCode} className="flex flex-wrap items-center gap-2 p-2 bg-gray-50 rounded-lg">
                        <div className="flex-1">
                          <div className="text-sm font-medium text-gray-800">{item.label}</div>
                          {item.wasOverridden && (
                            <div className="text-xs text-amber-600 flex items-center gap-1">
                              <AlertCircle className="h-3 w-3" />
                              Öneri: {item.suggestedAmount.toLocaleString("tr-TR")} ₺
                            </div>
                          )}
                        </div>
                        <div className="relative">
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`${item.label} tutarı`}
                            aria-invalid={packageAmountError(item) !== null}
                            value={item.amountText ?? String(item.finalAmount)}
                            onChange={(e) => updateComputedItem(index, e.target.value)}
                            disabled={!item.isEditable}
                            className={`w-28 border rounded-lg px-3 py-1.5 text-sm text-right focus:ring-2 focus:ring-amber-200 focus:border-amber-400 ${
                              !item.isEditable ? "bg-gray-100 text-gray-500" : ""
                            } ${item.wasOverridden ? "border-amber-400 bg-amber-50" : ""}`}
                          />
                          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">₺</span>
                        </div>
                        {item.wasOverridden && (
                          <span className="text-xs bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded">MANUEL</span>
                        )}
                        {packageAmountError(item) && <p role="alert" className="w-full text-xs text-red-600">{packageAmountError(item)}</p>}
                      </div>
                    ))}
                    {packageNotices.map((notice) => (
                      <p key={notice.code} data-testid="paket-oneri-uyarisi" className="text-xs text-amber-800">{notice.message}</p>
                    ))}
                    {/* Önerisi hesaplanamayan kalemler: tutar alanı YOK (0 yazılmaz); karar ve metin sunucudandır */}
                    {incompleteSuggestion?.notCalculableItems.map((item) => (
                      <div
                        key={`hesaplanamadi-${item.itemCode}`}
                        data-testid="paket-kalem-hesaplanamadi"
                        className="flex items-center gap-2 p-2 bg-amber-50 border border-amber-200 rounded-lg"
                      >
                        <div className="flex-1">
                          <div className="text-sm font-medium text-gray-800">{item.label}</div>
                          <div className="text-xs text-amber-700 flex items-center gap-1">
                            <AlertCircle className="h-3 w-3" />
                            Tutar yok — hesaplanamadı (sıfır değildir)
                          </div>
                        </div>
                        <span className="text-xs bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded">HESAPLANAMADI</span>
                      </div>
                    ))}
                  </div>
                  {incompleteSuggestion && (
                    <div
                      data-testid="paket-oneri-eksik"
                      className="mt-2 p-3 text-xs text-amber-900 bg-amber-50 border border-amber-300 rounded-lg space-y-1"
                    >
                      <div>{incompleteSuggestion.message}</div>
                      {incompleteSuggestion.requiredInfo.length > 0 && (
                        <div data-testid="paket-oneri-gereken-bilgi" className="font-medium">
                          Gereken bilgi: {incompleteSuggestion.requiredInfo.join("; ")}
                        </div>
                      )}
                      <div data-testid="paket-oneri-sonraki-adim">
                        Öneri eksik olduğu için bu paketten talep oluşturma kapalıdır. Kalemleri elle girmek için “Manuel Giriş”i kullanın.
                      </div>
                    </div>
                  )}
                </div>
              ) : selectedPackage ? (
                <div className="text-center py-4 text-sm text-gray-500">
                  Kalem bulunamadı
                </div>
              ) : null}
            </>
          )}

          {/* Manuel Mod */}
          {mode === "manual" && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-medium text-gray-700">Masraf Kalemleri</label>
                <button
                  onClick={addItem}
                  className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Kalem Ekle
                </button>
              </div>
              <div className="space-y-2">
                {items.map((item, index) => (
                  <div key={index} className="flex flex-wrap gap-2 items-start">
                    <select
                      aria-label={`${index + 1}. kalem türü`}
                      value={item.type}
                      onChange={(e) => updateItem(index, "type", e.target.value)}
                      className="w-32 border rounded-lg px-2 py-2 text-sm focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
                    >
                      {catalogError && (
                        <option value="" disabled>
                          Katalog yüklenemedi — kalem seçilemez
                        </option>
                      )}
                      {expenseTypes.map((type) => (
                        <option key={type.value} value={type.value}>
                          {type.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      aria-label={`${index + 1}. kalem açıklaması`}
                      value={item.description}
                      onChange={(e) => updateItem(index, "description", e.target.value)}
                      placeholder="Açıklama"
                      className="flex-1 min-w-0 border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
                    />
                    <div className="relative">
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`${index + 1}. kalem tutarı`}
                        aria-invalid={manualAmountError(item) !== null}
                        value={item.amountText}
                        onChange={(e) => updateItem(index, "amount", e.target.value)}
                        placeholder="0"
                        className="w-24 border rounded-lg px-3 py-2 text-sm text-right focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-400">₺</span>
                    </div>
                    {items.length > 1 && (
                      <button
                        type="button"
                        aria-label={`${index + 1}. kalemi sil`}
                        onClick={() => removeItem(index)}
                        className="p-2 text-red-500 hover:bg-red-50 rounded-lg"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                    {manualAmountError(item) && <p role="alert" className="w-full text-xs text-red-600">{manualAmountError(item)}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Toplam */}
          <div className="flex items-center justify-between py-3 px-4 bg-amber-50 rounded-lg border border-amber-200">
            <div>
              <span className="font-medium text-amber-800">Toplam Tutar</span>
              {mode === "package" && !packageIncomplete && !invalidAmount && totalSuggested !== totalAmount && (
                <div className="text-xs text-amber-600">
                  Öneri: {totalSuggested.toLocaleString("tr-TR")} ₺
                </div>
              )}
              {packageIncomplete && !invalidAmount && (
                <div data-testid="masraf-toplam-belirli-kalemler" className="text-xs text-amber-700">
                  Tutarı belirli kalemler: {totalAmount.toLocaleString("tr-TR")} ₺ ({notCalculableLabels(incompleteSuggestion)} dahil değil)
                </div>
              )}
            </div>
            <span className="text-lg font-bold text-amber-900">
              {packageIncomplete || invalidAmount ? (
                <span data-testid="masraf-toplam-gosterilemez">gösterilemez</span>
              ) : (
                <>{totalAmount.toLocaleString("tr-TR")} ₺</>
              )}
            </span>
          </div>

          {/* Son Ödeme Tarihi */}
          <div>
            <label htmlFor="expense-due-date" className="block text-sm font-medium text-gray-700 mb-1">Son Ödeme Tarihi</label>
            <input
              id="expense-due-date"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-200 focus:border-blue-400"
            />
          </div>

          {/* Notlar */}
          <div>
            <label htmlFor="expense-notes" className="block text-sm font-medium text-gray-700 mb-1">Notlar (Opsiyonel)</label>
            <textarea
              id="expense-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Ek açıklama..."
              rows={2}
              className="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-200 focus:border-blue-400 resize-none"
            />
          </div>

          {/* Gönderim Seçenekleri */}
          <div className="space-y-2 p-3 bg-gray-50 rounded-lg">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={paidByLawyer}
                onChange={(e) => {
                  setPaidByLawyer(e.target.checked);
                  if (e.target.checked) setSendAfterCreate(false);
                }}
                className="rounded border-gray-300 text-green-600 focus:ring-green-500"
              />
              <span className="text-sm text-gray-700">
                <span className="font-medium">Kendim karşıladım</span>
                <span className="text-gray-500 text-xs block">Masraf bakiyeye eklenir, müvekkilden tahsil edilecek olarak işaretlenir</span>
                {/* FINAL R03 F07 K5: yetki sunucuda aranır; oturumda avukat unvanı bulunmadığı için ekran koşulu yazar. */}
                <span className="text-gray-500 text-xs block">Bu kaydı yalnız büro ortağı ya da yöneticisi yapabilir.</span>
              </span>
            </label>
            
            {!paidByLawyer && (
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={willSend}
                  disabled={mode === "package"}
                  onChange={(e) => setSendAfterCreate(e.target.checked)}
                  className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
                <span className="text-sm text-gray-700">
                  Oluşturduktan sonra e-posta gönderim onayı iste
                  {mode === "package" && (
                    <span className="text-gray-500 text-xs block">Paket kipinde e-posta gönderimi bu pencerede henüz yapılamıyor; talep oluşturulur, e-posta gönderilmez.</span>
                  )}
                </span>
              </label>
            )}
          </div>
          </fieldset>
        </div>

        {/* Kapalı dosya uyarısı ve zorunlu gerekçe (sunucu gerekçesiz isteği reddettikten sonra; talep oluşunca kalkar) */}
        {closedCaseReasonNeeded && (
          <div data-testid="expense-closed-case" className="mx-5 mb-3 p-3 rounded-lg border bg-amber-50 border-amber-300 text-sm text-amber-900">
            <p role="alert" className="font-medium">{closedCaseWarning}</p>
            <label className="block mt-2">
              Kapalı dosyada masraf gerekçesi (zorunlu)
              <textarea
                value={closedCaseReason}
                onChange={(event) => setClosedCaseReason(event.target.value)}
                disabled={loading}
                rows={2}
                className="mt-1 w-full border rounded-lg px-3 py-2 text-sm text-gray-900 focus:ring-2 focus:ring-amber-200 focus:border-amber-400 resize-none"
              />
            </label>
          </div>
        )}

        {/* Gönderim sonucu (talep oluşturulduktan sonra) */}
        {createdRequestId !== null && sendState !== null && (
          <div
            role={sendState.kind === "accepted" ? "status" : "alert"}
            data-testid="expense-send-result"
            data-state={sendState.kind}
            className={`mx-5 mb-3 p-3 rounded-lg border text-sm ${
              sendState.kind === "accepted"
                ? "bg-green-50 border-green-200 text-green-800"
                : sendState.kind === "uncertain"
                  ? "bg-amber-50 border-amber-300 text-amber-900"
                  : "bg-red-50 border-red-200 text-red-800"
            }`}
          >
            <p className="font-medium">
              {sendState.kind === "accepted"
                ? "Masraf talebi oluşturuldu; e-posta gönderim sunucusuna iletildi."
                : sendState.kind === "uncertain" || sendState.kind === "error"
                  ? sendState.kind === "error"
                    ? "Masraf talebi oluşturuldu; e-postanın gönderilip gönderilmediği bilinmiyor."
                    : "Masraf talebi oluşturuldu; e-postanın gönderilip gönderilmediği doğrulanamadı."
                  : "Masraf talebi oluşturuldu ancak e-posta gönderilemedi."}
            </p>
            <p className="mt-1">{sendState.message}</p>
            {sendState.kind === 'approval' && (
              <p className="mt-2"><a href="/office-approvals?view=mine" target="_blank" rel="noreferrer" className="underline">Onay Kutusu</a> — karar: {sendState.approvalStatus}. Onaydan sonra gönderimi kontrol edin.</p>
            )}
            {sendState.kind !== "accepted" && sendState.requiredInfo.length > 0 && (
              <p className="mt-1">Gereken bilgi: {sendState.requiredInfo.join("; ")}</p>
            )}
            {sendState.kind === "uncertain" ? (
              <p className="mt-1 text-xs">Başarılı sayılmadı. Mükerrer e-posta gitmemesi için bu talep için tekrar gönderilmez.</p>
            ) : sendState.kind !== "accepted" && sendState.retryable ? (
              <p className="mt-1 text-xs">Talep kaydedildi. "Yeniden Dene" aynı talebi kullanır; ikinci talep oluşturulmaz. Eksik ayarı başka sekmede tamamlayıp burada yeniden deneyebilirsiniz; pencereyi kapatırsanız bu talep buradan yeniden gönderilemez.</p>
            ) : sendState.kind !== "accepted" ? (
              <p className="mt-1 text-xs">Talep kaydedildi. Bu talebin kalemleri e-posta için geçerli değil; bu pencereden yeniden denenemez.</p>
            ) : null}
          </div>
        )}

        {/* Footer */}
        <div className="px-5 py-4 border-t bg-gray-50 flex items-center justify-end gap-3">
          <button
            onClick={handleClose}
            className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded-lg"
          >
            {createdRequestId !== null ? "Kapat" : "İptal"}
          </button>
          {/* Talep oluşturulduktan sonra gönderim sonucu kesinleştiyse (kabul / belirsiz) ikinci gönderim düğmesi yoktur;
              yalnız kesin başarısızlıkta / sonuç alınamadığında aynı talebi yeniden deneme düğmesi vardır. */}
          {(createdRequestId === null || (sendState !== null && sendState.kind !== "accepted" && (sendState.retryable || sendState.kind === 'approval')) || loading) && (
          <button
            onClick={handleSubmit}
            disabled={loading || totalAmount <= 0 || packageIncomplete || invalidAmount || (createdRequestId === null && !target) || (closedCaseReasonNeeded && !closedCaseReason.trim())}
            className="px-4 py-2 text-sm bg-amber-600 text-white rounded-lg hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : paidByLawyer ? (
              <CheckCircle className="h-4 w-4" />
            ) : willSend ? (
              <Send className="h-4 w-4" />
            ) : (
              <CheckCircle className="h-4 w-4" />
            )}
            {createdRequestId !== null ? (loading ? "Kontrol ediliyor…" : sendState?.kind === 'approval' ? 'Onay Durumunu Kontrol Et ve Gönder' : "Yeniden Dene") : paidByLawyer ? "Karşıladım & Kaydet" : willSend ? "Oluştur ve Gönderim Onayı İste" : "Oluştur"}
          </button>
          )}
        </div>
      </div>
    </div>
  );
}
