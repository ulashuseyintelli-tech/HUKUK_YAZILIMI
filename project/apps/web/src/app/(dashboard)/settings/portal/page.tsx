"use client";

import { useEffect, useState, useRef } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { isClientFinanceDenied } from "@/lib/recovery-scope";
import { downloadVerified, validateDownloadBody } from "@/lib/verified-download";
import { Globe, FileText, MessageCircle, CheckCircle, XCircle, Clock, Send, User, Eye } from "lucide-react";

// F09 R03 PR-6: büro inceleme listesi ham clientId yerine müvekkil adı + dosya numarası döndürür;
// eşleşme yoksa alan null gelir (ad / numara uydurulmaz).
interface PendingDocument {
  id: string;
  client: { id: string; displayName: string | null } | null;
  case: { id: string; fileNumber: string } | null;
  /** F09 R03 K11: `false` = müvekkilin hiç dosyası yok; belge açılamaz ve karara bağlanamaz. */
  clientHasCase?: boolean;
  type: string;
  title: string;
  fileName: string;
  /** S40-A: `true` = ad ve açıklama mali izin olmadığı için gizlendi; `title` genel açıklamadır, içerik de açılmaz. */
  contentHidden?: boolean;
  fileSize: number;
  createdAt: string;
}

interface ClientWithMessages {
  id: string;
  displayName: string;
  type: string;
  /** F09 R03 K11: `false` = müvekkilin hiç dosyası yok; mesaj yalnız okunur. */
  clientHasCase?: boolean;
  /** F09 K15: `true` = portal erişimi kapalı; geçmiş okunur, yeni mesajı sunucu reddeder. */
  portalClosed?: boolean;
  unreadCount: number;
  lastMessage?: { content: string; contentHidden?: boolean; createdAt: string; senderType: string };
}

interface Message {
  id: string;
  content: string;
  /** S40-A: `true` = metin mali izin olmadığı için gizlendi; `content` sunucunun genel açıklamasıdır. */
  contentHidden?: boolean;
  senderType: string;
  senderName: string;
  createdAt: string;
  isRead?: boolean;
}

// Sunucudaki üst sınırla aynı (API: PORTAL_MESSAGE_MAX_LENGTH).
const MESSAGE_MAX_LENGTH = 5000;

// F09 R03 PR-7 (tercih 12): sunucu EN YENİ sayfayı (artan sırada) döndürür; eski mesajlar `before` ile okunur.
// Sayfa boyu sunucuda sabittir; tam sayfa geldiyse daha eski mesaj olabilir.
const MESSAGE_PAGE_SIZE = 50;

/**
 * En yeni sayfayı, daha önce yüklenmiş ESKİ sayfaları silmeden listeye işler. Önceki listeyle hiç kesişmeyen sayfa
 * (ilk okuma ya da arada bir sayfadan fazla yeni mesaj) listeyi tümüyle yeniler: arada görünmeyen boşluk kalmaz.
 */
function mergeLatestPage<T extends { id: string }>(previous: T[], page: T[]): { rows: T[]; replaced: boolean } {
  const pageIds = new Set(page.map(row => row.id));
  const overlap = previous.findIndex(row => pageIds.has(row.id));
  if (overlap < 0) return { rows: page, replaced: true };
  return { rows: [...previous.slice(0, overlap), ...page], replaced: false };
}

// F09 R03 PR-9 (tercih 13): büro belgeyi görerek karar verir. Yeni sekmede YALNIZ güvenle gösterilebilen türler açılır.
// Karar sunucunun bildirdiği türe göre verilir (sunucu türü saklanan dosyanın denetimli uzantısından üretir; müvekkilin
// beyan ettiği türü kullanmaz) ve blob, buradaki SABİT türle yeniden sarılır: tarayıcı içeriği başka bir tür olarak
// yorumlayamaz. Betik çalıştırabilecek tür (text/html, image/svg+xml …) listede yoktur; diğer her şey indirme olur.
const INLINE_VIEWABLE_TYPES: ReadonlyMap<string, string> = new Map([
  ["application/pdf", "application/pdf"],
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
]);
// Sekme, açılır pencere engeline takılmamak için tıklama anında (istekten ÖNCE) alınır; yalnız adı güvenle
// gösterilebilir türe işaret eden belgede. Sekmenin kullanılıp kullanılmayacağına yine sunucu türü karar verir.
const VIEWABLE_FILE_NAME = /\.(pdf|png|jpe?g)$/i;
const OBJECT_URL_POLL_MS = 2000;
const OBJECT_URL_MAX_LIFETIME_MS = 10 * 60 * 1000;

/** Object URL sekme kapanınca (en geç üst sürede) serbest bırakılır; açık sekmedeki belge o ana kadar okunur kalır. */
function releaseObjectUrlWhenTabCloses(tab: Window, url: string) {
  const startedAt = Date.now();
  const timer = window.setInterval(() => {
    if (tab.closed || Date.now() - startedAt >= OBJECT_URL_MAX_LIFETIME_MS) {
      window.clearInterval(timer);
      window.URL.revokeObjectURL(url);
    }
  }, OBJECT_URL_POLL_MS);
}

/** Okuma hatasının görünen metni: yetkisizlik (403) gövdesinde ileti yoktur, neden burada söylenir. */
function portalReadErrorMessage(error: unknown, fallback: string): string {
  if ((error as { status?: unknown } | null)?.status === 403) return "Portal mesajlarını ve belgelerini görme yetkiniz yok.";
  return toActionErrorMessage(error, fallback);
}

/** Belge açma hatasının görünen metni: kapsam dışı / bulunmayan belge ile yetkisizlik anlaşılır biçimde ayrılır. */
function documentOpenErrorMessage(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (isClientFinanceDenied(error)) return toActionErrorMessage(error, "Bu belgeyi açma yetkiniz yok.");
  if (status === 403) return "Bu belgeyi açma yetkiniz yok.";
  if (status === 404) return "Belge bulunamadı ya da bu belgeyi görme yetkiniz yok.";
  return toActionErrorMessage(error, "Belge açılamadı.");
}

const PORTAL_CLOSED_MARK = <span className="shrink-0 rounded bg-gray-200 px-1.5 py-0.5 text-xs font-normal text-gray-700">Portal kapalı</span>;

const DOC_TYPES: Record<string, string> = {
  VEKALET: "Vekaletname",
  KIMLIK: "Kimlik Belgesi",
  SOZLESME: "Sözleşme",
  DIGER: "Diğer",
};

export default function PortalManagementPage() {
  const [activeTab, setActiveTab] = useState<"documents" | "messages">("documents");
  const [pendingDocs, setPendingDocs] = useState<PendingDocument[]>([]);
  const [clients, setClients] = useState<ClientWithMessages[]>([]);
  const [selectedClient, setSelectedClient] = useState<ClientWithMessages | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [newMessage, setNewMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  // WSMR-A4m: her okuma/gonderme yuzeyi kendi hatasini AYRI tasir; "bos" ile
  // "okunamadi" karistirilmaz.
  const [docsError, setDocsError] = useState<string | null>(null);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const messageContextRef = useRef(0);
  const readInFlightRef = useRef(new Set<string>());
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  useEffect(() => () => { messageContextRef.current += 1; }, []);
  // F09 R03 PR-7: eski sayfalar. Liste aynasından en eski yüklü mesaj okunur.
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const messagesRef = useRef<Message[]>([]);
  /**
   * Listeye TEK yazım yolu: ayna, durumla aynı anda güncellenir. Aynı render aralığında çözülen ikinci yanıt
   * (gönderim sonrası yenileme + eski sayfa) hesabını bayat listeden yapıp öncekinin yazdığını ezemez.
   */
  const writeMessages = (next: Message[]) => {
    messagesRef.current = next;
    setMessages(next);
  };
  const olderInFlightRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const lastShownMessageIdRef = useRef<string | null>(null);
  // En yeni mesaj değişince (ilk okuma / gönderim) liste sonuna inilir; eski sayfa eklenmesi ya da okundu
  // güncellemesi son mesajı değiştirmediği için kaydırmaz.
  useEffect(() => {
    const last = messages.length ? messages[messages.length - 1].id : null;
    if (last && last !== lastShownMessageIdRef.current) messagesEndRef.current?.scrollIntoView?.({ block: "end" });
    lastShownMessageIdRef.current = last;
  }, [messages]);
  const [rejectionDocument, setRejectionDocument] = useState<PendingDocument | null>(null);
  const [clientRejectionReason, setClientRejectionReason] = useState("");
  const [internalReviewNote, setInternalReviewNote] = useState("");
  const [rejectionError, setRejectionError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  // F09 R03 PR-9: belge başına "açılıyor" durumu ve AYRI, görünür hata ("boş liste" ya da karar hatasıyla karışmaz).
  const [openingDocs, setOpeningDocs] = useState<Record<string, boolean>>({});
  const [openErrors, setOpenErrors] = useState<Record<string, string>>({});
  const openInFlightRef = useRef(new Set<string>());
  // F09 R03 K11: onay reddi (kapsam dışı, dosyasız müvekkil, başkası karara bağlamış) belgenin satırında görünür.
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approveErrors, setApproveErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (activeTab === "documents") {
      fetchPendingDocs();
    } else {
      fetchClients();
    }
  }, [activeTab]);

  /**
   * WSMR-A4m · Okuma başarısız olunca `setPendingDocs([])` "Bekleyen belge
   * yok" render'ini TETİKLİYORDU — gerçekte onaylanmayı bekleyen belgeler
   * OLDUĞU hâlde okunamadığında hiç yokmuş gibi görünüyordu (admin bekleyen
   * onayları KAÇIRABİLİRDİ). Artık liste boşaltılmaz, hata ayrı görünür olur.
   */
  const fetchPendingDocs = async () => {
    setLoading(true);
    setDocsError(null);
    try {
      const res = await api.get("/portal/admin/documents/pending");
      const rows = Array.isArray(res.data) ? res.data : (res.data?.data ?? null);
      if (!Array.isArray(rows)) throw new Error("MALFORMED_PENDING_DOCS");
      setPendingDocs(rows);
    } catch (e) {
      setDocsError(portalReadErrorMessage(e, "Bekleyen belgeler yüklenemedi."));
    } finally {
      setLoading(false);
    }
  };

  /**
   * WSMR-A4m · Okuma başarısız olunca liste sessizce eski/boş hâlde
   * kalıyordu ve ekran "Portal erişimi olan müvekkil yok" diyebiliyordu —
   * gerçek durumla ilgisi olmayan bir olgu iddiası. Artık hata görünür olur.
   * `background`: sekme "yükleniyor" durumuna alınmaz; yoksa açık ileti yeniden çizilip kapanır.
   */
  const fetchClients = async (background = false) => {
    if (!background) setLoading(true);
    setClientsError(null);
    try {
      const res = await api.get("/portal/admin/messages/clients");
      const rows = Array.isArray(res.data) ? res.data : (res.data?.data ?? null);
      if (!Array.isArray(rows)) throw new Error("MALFORMED_CLIENT_LIST");
      setClients(rows);
    } catch (e) {
      setClientsError(portalReadErrorMessage(e, "Müvekkil listesi yüklenemedi."));
    } finally {
      if (!background) setLoading(false);
    }
  };

  const handleApprove = async (id: string) => {
    if (approvingId) return;
    setApprovingId(id);
    setApproveErrors(prev => { const next = { ...prev }; delete next[id]; return next; });
    try {
      await api.post(`/portal/admin/documents/${id}/approve`, {});
      await fetchPendingDocs();
    } catch (e) {
      setApproveErrors(prev => ({ ...prev, [id]: toActionErrorMessage(e, "Belge onaylanamadı.") }));
    } finally {
      setApprovingId(null);
    }
  };

  /**
   * F09 R03 PR-9: belgeyi büro kapsamlı görüntüleme ucundan alır. Salt okumadır; karar vermez, listeyi değiştirmez.
   * Gövde doğrulanmadan (boş / sıfır bayt / JSON hata gövdesi) hiçbir sekme ya da indirme tetiklenmez.
   */
  const handleOpen = async (doc: PendingDocument) => {
    if (openInFlightRef.current.has(doc.id)) return;
    openInFlightRef.current.add(doc.id);
    setOpeningDocs(prev => ({ ...prev, [doc.id]: true }));
    setOpenErrors(prev => { const next = { ...prev }; delete next[doc.id]; return next; });
    const tab = VIEWABLE_FILE_NAME.test(doc.fileName) ? window.open("", "_blank") : null;
    if (tab) tab.opener = null; // açılan belge bu pencereye geri erişemez
    try {
      const res = await api.get<Blob>(`/portal/admin/documents/${encodeURIComponent(doc.id)}/content`, { responseType: "blob" });
      const body: unknown = res?.data;
      if (!(body instanceof Blob) || !validateDownloadBody(body).ok) throw new Error("INVALID_DOCUMENT_BODY");
      const fixedType = INLINE_VIEWABLE_TYPES.get(body.type.split(";")[0].trim().toLowerCase());
      if (tab && !tab.closed && fixedType) {
        const url = window.URL.createObjectURL(new Blob([body], { type: fixedType }));
        tab.location.replace(url);
        releaseObjectUrlWhenTabCloses(tab, url);
      } else {
        // Tarayıcıda güvenle gösterilemeyen tür (ör. Word) ya da sekme açılamadı: indirme olarak sunulur.
        tab?.close();
        const outcome = downloadVerified(body, { fileName: doc.fileName, fallbackFileName: "belge" });
        if (!outcome.ok) throw new Error("INVALID_DOCUMENT_BODY");
      }
    } catch (e) {
      tab?.close();
      const message = e instanceof Error && e.message === "INVALID_DOCUMENT_BODY"
        ? "Sunucudan geçerli bir belge alınamadı; belge açılmadı."
        : documentOpenErrorMessage(e);
      setOpenErrors(prev => ({ ...prev, [doc.id]: message }));
    } finally {
      openInFlightRef.current.delete(doc.id);
      setOpeningDocs(prev => { const next = { ...prev }; delete next[doc.id]; return next; });
    }
  };

  const openRejection = (document: PendingDocument) => {
    setRejectionDocument(document);
    setClientRejectionReason("");
    setInternalReviewNote("");
    setRejectionError(null);
  };

  const handleReject = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!rejectionDocument || rejecting) return;
    const reason = clientRejectionReason.trim();
    if (!reason || reason.length > 500) {
      setRejectionError("Müvekkile gösterilecek ret gerekçesi 1–500 karakter olmalıdır.");
      return;
    }
    setRejecting(true);
    setRejectionError(null);
    try {
      await api.post(`/portal/admin/documents/${rejectionDocument.id}/reject`, {
        note: internalReviewNote,
        clientRejectionReason: reason,
      });
      setRejectionDocument(null);
      await fetchPendingDocs();
    } catch (e) {
      setRejectionError(toActionErrorMessage(e, "Belge reddedilemedi."));
    } finally {
      setRejecting(false);
    }
  };

  /** Listing a conversation is read-only; only an explicit message open acknowledges it. */
  const selectClient = async (client: ClientWithMessages) => {
    const context = ++messageContextRef.current;
    setSelectedClient(client);
    writeMessages([]);
    setReadErrors({});
    setSending(false);
    setSendError(null);
    setMessagesError(null);
    setHasOlder(false);
    setOlderError(null);
    try {
      const res = await api.get<{ messages: any[] }>(`/portal/admin/messages/${client.id}`);
      const rows = res.data?.messages;
      if (!Array.isArray(rows)) throw new Error("MALFORMED_MESSAGE_LIST");
      if (context !== messageContextRef.current) return;
      writeMessages(rows);
      setHasOlder(rows.length >= MESSAGE_PAGE_SIZE);
    } catch (e) {
      if (context !== messageContextRef.current) return;
      writeMessages([]);
      setMessagesError(portalReadErrorMessage(e, "Mesajlar yüklenemedi."));
    }
  };

  /**
   * F09 R03 PR-7: en eski yüklü mesajdan ESKİ sayfayı okur ve listenin başına ekler. Salt okumadır (okundu yalnız
   * mesajın açılmasıyla kaydedilir). Müvekkil değiştiyse bayat yanıt yeni seçimin listesine yazılmaz.
   */
  const loadOlderMessages = async () => {
    const oldest = messagesRef.current[0];
    if (!selectedClient || !oldest || olderInFlightRef.current) return;
    const context = messageContextRef.current;
    const clientId = selectedClient.id;
    olderInFlightRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const res = await api.get<{ messages: any[] }>(`/portal/admin/messages/${clientId}?before=${encodeURIComponent(oldest.id)}`);
      const rows = res.data?.messages;
      if (!Array.isArray(rows)) throw new Error("MALFORMED_MESSAGE_LIST");
      if (context !== messageContextRef.current || messagesRef.current[0]?.id !== oldest.id) return;
      const known = new Set(messagesRef.current.map(row => row.id));
      writeMessages([...(rows as Message[]).filter(row => !known.has(row.id)), ...messagesRef.current]);
      setHasOlder(rows.length >= MESSAGE_PAGE_SIZE);
    } catch (e) {
      if (context === messageContextRef.current) setOlderError(toActionErrorMessage(e, "Daha eski mesajlar yüklenemedi."));
    } finally {
      olderInFlightRef.current = false;
      setLoadingOlder(false);
    }
  };

  const openMessage = async (message: Message) => {
    if (!selectedClient || message.senderType !== "CLIENT" || message.contentHidden || message.isRead || readInFlightRef.current.has(message.id)) return;
    const context = messageContextRef.current;
    const clientId = selectedClient.id;
    readInFlightRef.current.add(message.id);
    try {
      const result = await api.post<{ success: boolean }>(`/portal/admin/messages/${clientId}/${message.id}/read`, {});
      if (result.data?.success !== true) throw new Error("MALFORMED_READ_RESULT");
      if (context !== messageContextRef.current) return;
      writeMessages(messagesRef.current.map(row => row.id === message.id ? { ...row, isRead: true } : row));
      setReadErrors(prev => { const next = { ...prev }; delete next[message.id]; return next; });
      void fetchClients(true);
    } catch (error) {
      if (context === messageContextRef.current) setReadErrors(prev => ({ ...prev, [message.id]: toActionErrorMessage(error, "Okunma kaydı kaydedilemedi.") }));
    } finally {
      readInFlightRef.current.delete(message.id);
    }
  };

  /**
   * WSMR-A4m · Gönderim başarısız olunca hiçbir geri bildirim yoktu — admin
   * "Gönder"e tıkladı, yazı kayboldu mu bilemiyordu (yazılan metin
   * KORUNUYORDU ama bu görünmüyordu). Artık hata görünür olur.
   */
  const sendMessage = async () => {
    if (!newMessage.trim() || !selectedClient) return;
    const context = messageContextRef.current;
    const clientId = selectedClient.id;
    setSending(true);
    setSendError(null);
    try {
      await api.post(`/portal/admin/messages/${clientId}`, { content: newMessage });
      if (context !== messageContextRef.current) return;
      setNewMessage("");
      // Mesajları yenile
      const res = await api.get<{ messages: any[] }>(`/portal/admin/messages/${clientId}`);
      if (context !== messageContextRef.current) return;
      const rows = res.data?.messages;
      if (Array.isArray(rows)) {
        // F09 R03 PR-7: gönderim sonrası yenileme, yüklenmiş eski sayfaları silmez.
        const merged = mergeLatestPage(messagesRef.current, rows as Message[]);
        writeMessages(merged.rows);
        if (merged.replaced) {
          setHasOlder(rows.length >= MESSAGE_PAGE_SIZE);
          setOlderError(null);
        }
      }
    } catch (e) {
      if (context !== messageContextRef.current) return;
      setSendError(toActionErrorMessage(e, "Mesaj gönderilemedi."));
    } finally {
      if (context === messageContextRef.current) setSending(false);
    }
  };

  // Yazma kapalıysa giriş alanı yerine nedeni ve ne yapılacağı görünür (sunucu da aynı isteği reddeder).
  const writeClosedReason = selectedClient?.portalClosed
    ? "Bu müvekkilin portal erişimi kapalı; yazışmayı yalnız okuyabilirsiniz. Yeni mesaj için önce müvekkil kartından portal erişimi açılmalıdır."
    : selectedClient?.clientHasCase === false
      ? "Bu müvekkilin dosyası yok; mesajları yalnız okuyabilirsiniz. Yanıt yazmak için önce bu müvekkille dosya açın."
      : null;

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Globe className="h-5 w-5 text-blue-600" />
        <h1 className="text-xl font-semibold">Portal Yönetimi</h1>
      </div>
      {/* F09 R03 K11: iki liste de dosya görevine göre süzülür; boş liste "büroda hiç yok" anlamına gelmez. */}
      <p className="text-xs text-gray-500">Yalnız görevli olduğunuz dosyaların müvekkilleri listelenir. Hiç dosyası olmayan müvekkili portal erişimini yöneten yetkili görür.</p>

      {/* Tabs */}
      <div className="flex gap-4 border-b">
        <button onClick={() => setActiveTab("documents")} className={`pb-2 px-1 text-sm font-medium border-b-2 ${activeTab === "documents" ? "border-blue-600 text-blue-600" : "border-transparent text-gray-600"}`}>
          <FileText className="h-4 w-4 inline mr-1" /> Bekleyen Belgeler {pendingDocs.length > 0 && <span className="ml-1 bg-red-500 text-white text-xs px-1.5 py-0.5 rounded-full">{pendingDocs.length}</span>}
        </button>
        <button onClick={() => setActiveTab("messages")} className={`pb-2 px-1 text-sm font-medium border-b-2 ${activeTab === "messages" ? "border-blue-600 text-blue-600" : "border-transparent text-gray-600"}`}>
          <MessageCircle className="h-4 w-4 inline mr-1" /> Mesajlar {clients.filter(c => c.unreadCount > 0).length > 0 && <span className="ml-1 bg-red-500 text-white text-xs px-1.5 py-0.5 rounded-full">{clients.reduce((sum, c) => sum + c.unreadCount, 0)}</span>}
        </button>
      </div>

      {activeTab === "documents" && rejectionDocument && (
        <section aria-labelledby="document-rejection-title" className="rounded-lg border bg-white p-4">
          <form aria-label="Belge ret kararı" onSubmit={handleReject} className="max-w-lg space-y-4">
            <h2 id="document-rejection-title" className="font-semibold">Belgeyi reddet: {rejectionDocument.contentHidden ? rejectionDocument.fileName : rejectionDocument.title}</h2>
            <div>
              <label htmlFor="client-rejection-reason" className="block text-sm font-medium">Müvekkile gösterilecek ret gerekçesi</label>
              <p className="mb-1 text-xs text-gray-500">Kısa bir açıklama yazın. Bu alan müvekkilin portal bildiriminde görünür.</p>
              <textarea id="client-rejection-reason" autoFocus required maxLength={500} value={clientRejectionReason} onChange={e => setClientRejectionReason(e.target.value)} disabled={rejecting} className="w-full rounded border p-2 text-sm" rows={3} />
            </div>
            <div>
              <label htmlFor="internal-review-note" className="block text-sm font-medium">İç inceleme notu (isteğe bağlı)</label>
              <p className="mb-1 text-xs text-gray-500">Yalnız büro içindir; portal bildirimine aktarılmaz.</p>
              <textarea id="internal-review-note" value={internalReviewNote} onChange={e => setInternalReviewNote(e.target.value)} disabled={rejecting} className="w-full rounded border p-2 text-sm" rows={3} />
            </div>
            {rejectionError && <p role="alert" className="text-sm text-red-700">{rejectionError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" disabled={rejecting} onClick={() => setRejectionDocument(null)} className="rounded border px-3 py-2 text-sm">Vazgeç</button>
              <button type="submit" disabled={rejecting} className="rounded bg-red-600 px-3 py-2 text-sm text-white disabled:opacity-50">{rejecting ? "Reddediliyor…" : "Ret kararını kaydet"}</button>
            </div>
          </form>
        </section>
      )}

      {loading ? (
        <div className="flex items-center justify-center h-64"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>
      ) : activeTab === "documents" ? (
        /* Bekleyen Belgeler */
        docsError ? (
          /* WSMR-A4m: okuma HATASI "bekleyen belge yok" ile AYNI gorunemez. */
          <div className="text-center py-12 bg-red-50 rounded-lg border border-red-200" role="alert">
            <XCircle className="h-10 w-10 text-red-500 mx-auto mb-3" />
            <p className="text-red-700 font-medium">{docsError}</p>
            <button
              type="button"
              onClick={fetchPendingDocs}
              className="mt-2 text-xs text-blue-600 underline hover:text-blue-800"
            >
              Tekrar dene
            </button>
          </div>
        ) : pendingDocs.length === 0 ? (
          <div className="text-center py-12 bg-gray-50 rounded-lg">
            <CheckCircle className="h-12 w-12 text-green-500 mx-auto mb-3" />
            <p className="text-gray-600">Bekleyen belge yok</p>
          </div>
        ) : (
          <div role="region" aria-label="Bekleyen belgeler tablosu" tabIndex={0} className="bg-white rounded-lg border overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 border-b">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Belge</th>
                  <th className="text-left px-4 py-3 font-medium">Müvekkil</th>
                  <th className="text-left px-4 py-3 font-medium">Dosya</th>
                  <th className="text-left px-4 py-3 font-medium">Tür</th>
                  <th className="text-left px-4 py-3 font-medium">Boyut</th>
                  <th className="text-left px-4 py-3 font-medium">Tarih</th>
                  <th className="text-right px-4 py-3 font-medium">İşlem</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {pendingDocs.map(doc => (
                  <tr key={doc.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3">
                      <div className={doc.contentHidden ? "max-w-xs text-xs italic text-gray-600" : "font-medium"}>{doc.title}</div>
                      <div className="text-xs text-gray-500">{doc.fileName}</div>
                    </td>
                    <td className="px-4 py-3" data-testid={`pending-doc-client-${doc.id}`}>{doc.client?.displayName || "—"}</td>
                    <td className="px-4 py-3 text-gray-600" data-testid={`pending-doc-case-${doc.id}`}>{doc.case?.fileNumber || "—"}</td>
                    <td className="px-4 py-3">{DOC_TYPES[doc.type] || doc.type}</td>
                    <td className="px-4 py-3 text-gray-600">{formatFileSize(doc.fileSize)}</td>
                    <td className="px-4 py-3 text-gray-600">{new Date(doc.createdAt).toLocaleDateString("tr-TR")}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <button type="button" disabled={doc.clientHasCase === false || doc.contentHidden || !!openingDocs[doc.id]} aria-describedby={doc.contentHidden ? `pending-doc-hidden-${doc.id}` : undefined} onClick={() => void handleOpen(doc)} className="px-3 py-1 border border-gray-300 text-gray-700 text-xs rounded hover:bg-gray-100 disabled:opacity-50 flex items-center gap-1">
                          <Eye className="h-3 w-3" /> {openingDocs[doc.id] ? "Açılıyor…" : "Aç"}
                        </button>
                        <button disabled={doc.clientHasCase === false || rejecting || approvingId !== null} onClick={() => handleApprove(doc.id)} className="px-3 py-1 bg-green-600 text-white text-xs rounded hover:bg-green-700 disabled:opacity-50 flex items-center gap-1">
                          <CheckCircle className="h-3 w-3" /> Onayla
                        </button>
                        <button disabled={doc.clientHasCase === false || rejecting} onClick={() => openRejection(doc)} className="px-3 py-1 bg-red-600 text-white text-xs rounded hover:bg-red-700 disabled:opacity-50 flex items-center gap-1">
                          <XCircle className="h-3 w-3" /> Reddet
                        </button>
                      </div>
                      {doc.contentHidden && <p id={`pending-doc-hidden-${doc.id}`} className="mt-1 text-xs text-gray-600">Müvekkilin mali bilgilerini görme izniniz olmadığı için belge açılamaz.</p>}
                      {doc.clientHasCase === false && <p className="mt-1 text-xs text-gray-600">Müvekkilin dosyası yok. Belgeyi açmak ve karara bağlamak için önce bu müvekkille dosya açın.</p>}
                      {approveErrors[doc.id] && <p role="alert" className="mt-1 text-xs text-red-700">{approveErrors[doc.id]}</p>}
                      {openErrors[doc.id] && <p role="alert" data-testid={`pending-doc-open-error-${doc.id}`} className="mt-1 text-xs text-red-700">{openErrors[doc.id]}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : (
        /* Mesajlar */
        <div className="flex gap-4 h-[calc(100vh-280px)]">
          {/* Müvekkil Listesi */}
          <div className="w-72 bg-white rounded-lg border overflow-hidden flex flex-col">
            <div className="p-3 border-b font-medium text-sm">Müvekkiller</div>
            <div className="flex-1 overflow-y-auto">
              {clientsError ? (
                /* WSMR-A4m: okuma HATASI "musteri yok" ile AYNI gorunemez. */
                <div className="p-4 text-center text-sm" role="alert">
                  <p className="text-red-600 font-medium">{clientsError}</p>
                  <button
                    type="button"
                    onClick={() => void fetchClients()}
                    className="mt-1 text-xs text-blue-600 underline hover:text-blue-800"
                  >
                    Tekrar dene
                  </button>
                </div>
              ) : clients.length === 0 ? (
                <div className="p-4 text-center text-gray-500 text-sm">Portal erişimi olan müvekkil yok</div>
              ) : (
                clients.map(client => (
                  <div key={client.id} onClick={() => selectClient(client)} className={`p-3 border-b cursor-pointer hover:bg-gray-50 ${selectedClient?.id === client.id ? "bg-blue-50" : ""}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-sm">{client.displayName}</span>
                      <span className="flex shrink-0 items-center gap-1">
                        {client.portalClosed && PORTAL_CLOSED_MARK}
                        {client.unreadCount > 0 && <span className="bg-red-500 text-white text-xs px-1.5 py-0.5 rounded-full">{client.unreadCount}</span>}
                      </span>
                    </div>
                    {client.lastMessage && (
                      <p className="text-xs text-gray-500 truncate mt-1">{client.lastMessage.content}</p>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Mesaj Alanı */}
          <div className="flex-1 bg-white rounded-lg border overflow-hidden flex flex-col">
            {!selectedClient ? (
              <div className="flex-1 flex items-center justify-center text-gray-500">
                <div className="text-center">
                  <MessageCircle className="h-12 w-12 mx-auto mb-3 text-gray-300" />
                  <p>Mesajlaşmak için bir müvekkil seçin</p>
                </div>
              </div>
            ) : (
              <>
                <div className="p-3 border-b font-medium text-sm flex items-center gap-2">
                  <User className="h-4 w-4" /> {selectedClient.displayName}
                  {selectedClient.portalClosed && PORTAL_CLOSED_MARK}
                </div>
                {messagesError && (
                  /* WSMR-A4m: mesaj okuma hatasi GORUNUR olur. */
                  <div role="alert" className="px-4 py-2 border-b bg-red-50 text-xs text-red-700 flex items-center justify-between gap-2">
                    <span>{messagesError}</span>
                    <button
                      type="button"
                      onClick={() => selectClient(selectedClient)}
                      className="underline hover:text-red-900 shrink-0"
                    >
                      Tekrar dene
                    </button>
                  </div>
                )}
                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {(hasOlder || olderError) && messages.length > 0 && (
                    /* F09 R03 PR-7: ilk sayfa en yeni mesajlardır; eskiler istenince okunur. */
                    <div className="text-center">
                      {olderError && <p role="alert" className="mb-1 text-xs text-red-700">{olderError}</p>}
                      <button
                        type="button"
                        onClick={() => void loadOlderMessages()}
                        disabled={loadingOlder}
                        className="text-xs text-blue-600 underline hover:text-blue-800 disabled:opacity-50"
                      >
                        {loadingOlder ? "Yükleniyor..." : "Daha eski mesajları göster"}
                      </button>
                    </div>
                  )}
                  {messages.map(msg => (
                    <div key={msg.id} className={`flex ${msg.senderType === "OFFICE" ? "justify-end" : "justify-start"}`}>
                      <div className={`max-w-[70%] rounded-lg p-3 ${msg.senderType === "OFFICE" ? "bg-blue-600 text-white" : "bg-gray-100"}`}>
                        {msg.contentHidden ? (
                          /* S40-A: metin okunmadığı için açma düğmesi yoktur ve okundu kaydı yazılmaz. */
                          <p className="text-sm italic">{msg.content}</p>
                        ) : msg.senderType === "CLIENT" ? <details onToggle={event => { if (event.currentTarget.open) void openMessage(msg); }}>
                          <summary className="cursor-pointer text-sm">Mesajı aç</summary>
                          <p className="text-sm whitespace-pre-wrap">{msg.content}</p>
                          {readErrors[msg.id] && <div role="alert" className="text-xs text-red-700">
                            {readErrors[msg.id]} <button type="button" className="underline" onClick={() => void openMessage(msg)}>Okunmayı yeniden kaydet</button>
                          </div>}
                        </details> : <p className="text-sm whitespace-pre-wrap">{msg.content}</p>}
                        <p className={`text-xs mt-1 ${msg.senderType === "OFFICE" ? "text-blue-200" : "text-gray-400"}`}>
                          {new Date(msg.createdAt).toLocaleString("tr-TR")}
                        </p>
                      </div>
                    </div>
                  ))}
                  <div ref={messagesEndRef} />
                </div>
                <div className="border-t p-3">
                  {sendError && (
                    <div role="alert" className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                      {sendError}
                    </div>
                  )}
                  {writeClosedReason ? (
                    <p className="text-sm text-gray-600">{writeClosedReason}</p>
                  ) : (
                  <div className="flex gap-2">
                    <input type="text" value={newMessage} onChange={e => setNewMessage(e.target.value)} onKeyPress={e => e.key === "Enter" && sendMessage()} placeholder="Mesajınızı yazın..." maxLength={MESSAGE_MAX_LENGTH} className="flex-1 border rounded-lg px-3 py-2" />
                    <button onClick={sendMessage} disabled={sending || !newMessage.trim()} className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2">
                      <Send className="h-4 w-4" /> Gönder
                    </button>
                  </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
