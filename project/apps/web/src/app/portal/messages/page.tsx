"use client";

import { useEffect, useState, useRef } from "react";
import { MessageCircle, Send, User, Building2 } from "lucide-react";
// CLIENT-CONFIG-P01: mesaj çağrıları `NEXT_PUBLIC_API_URL`'i hiç okumayan sabit
// `http://localhost:8080` adresine gidiyordu — farklı origin'li dağıtımlarda mesajlaşma
// (listeleme/okundu-işaretleme/gönderme) sessizce çalışmıyordu.
import { portalApiUrl } from "@/lib/config/portal-api-url";
import { toActionErrorMessage } from "@/lib/action-error";
import { handlePortalSessionRejection, newerPortalSessionToken } from "@/lib/portal-session";

interface Message {
  id: string;
  content: string;
  senderType: string;
  senderName: string;
  isRead: boolean;
  createdAt: string;
}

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

export default function PortalMessagesPage() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [newMessage, setNewMessage] = useState("");
  const [sending, setSending] = useState(false);
  // WSMR-A4g: okuma ve gonderme hatalari AYRI ayri gorunur olur.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  // Oturum reddedildi (401): portal çerçevesi giriş sayfasına yönlendirir; o ana kadar bu sayfa
  // "Mesajlar yüklenemedi" / "Henüz mesaj yok" GÖSTERMEZ ve yoklama durur.
  const [sessionRejected, setSessionRejected] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const messagesTokenRef = useRef<string | null>(null);
  const readInFlightRef = useRef(new Set<string>());
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  // F09 R03 PR-7: eski sayfalar. Liste aynasından en eski yüklü mesaj okunur.
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const messagesRef = useRef<Message[]>([]);
  const olderInFlightRef = useRef(false);
  const lastShownMessageIdRef = useRef<string | null>(null);
  /**
   * Listeye TEK yazım yolu: ayna, durumla aynı anda güncellenir. Aynı render aralığında çözülen ikinci yanıt
   * (yoklama + eski sayfa) hesabını bayat listeden yapıp öncekinin yazdığını ezemez.
   */
  const writeMessages = (next: Message[]) => {
    messagesRef.current = next;
    setMessages(next);
  };

  /** Oturum reddini işler; "REJECTED" ise yoklama durur ve sayfa içeriği gizlenir. */
  const checkSessionRejection = (res: Response, sentToken: string) => {
    const outcome = handlePortalSessionRejection({ status: res.status, sentToken });
    if (outcome === "REJECTED") {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
      setSessionRejected(true);
    }
    return outcome;
  };

  useEffect(() => {
    mountedRef.current = true;
    fetchMessages();
    // Her 10 saniyede bir mesajları güncelle
    const interval = setInterval(() => fetchMessages(), 10000);
    pollRef.current = interval;
    return () => {
      mountedRef.current = false;
      clearInterval(interval);
      pollRef.current = null;
    };
  }, []);

  useEffect(() => {
    // Yalnız EN YENİ mesaj değişince (ilk okuma / yeni mesaj / gönderim) liste sonuna inilir. Eski sayfanın başa
    // eklenmesi, yeni mesaj getirmeyen yoklama ve okundu güncellemesi kullanıcıyı okuduğu yerden en alta atmaz.
    const last = messages.length ? messages[messages.length - 1].id : null;
    if (last && last !== lastShownMessageIdRef.current) scrollToBottom();
    lastShownMessageIdRef.current = last;
  }, [messages]);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  const fetchMessages = async (retried = false) => {
    const token = localStorage.getItem("portal_token");
    // CLIENT-REMEDIATION-CLOSEOUT-R01: erken dönüşte de loading KESİN olarak kapatılır.
    // Önceki halde `return` ifadesi aşağıdaki try/finally'den ÖNCE çalıştığı için
    // `setLoading(false)` hiç çağrılmıyor ve token yokken kullanıcı KALICI spinner
    // görüyordu. API çağrısı yine yapılmaz (mevcut guard aynen korunur).
    if (!token) {
      setLoading(false);
      return;
    }
    setLoadError(null);
    try {
      const res = await fetch(portalApiUrl("/api/portal/messages"), {
        headers: { Authorization: `Bearer ${token}` },
      });
      // Oturum reddi: liste temizlenmez, hata bandı basılmaz.
      const session = checkSessionRejection(res, token);
      if (session === "REJECTED") return;
      if (session === "STALE") {
        // İstek eski oturumla gitmişti: geçerli oturum varsa liste onunla BİR kez yeniden okunur
        // ("Henüz mesaj yok" sahte boş durumu görünmesin).
        if (!retried && newerPortalSessionToken(token)) await fetchMessages(true);
        return;
      }
      if (!res.ok) throw new Error(`MESSAGES_HTTP_${res.status}`);
      const data = await res.json();
      // Govde SOZLESMEYE karsi dogrulanir: dizi degilse basari sayilmaz.
      if (!Array.isArray(data)) throw new Error("MALFORMED_MESSAGE_LIST");
      if (!mountedRef.current || localStorage.getItem("portal_token") !== token) return;
      // F09 R03 PR-7: yoklama, yüklenmiş eski sayfaları silmez. Oturum değiştiyse birikmiş liste KULLANILMAZ
      // (başka oturumun mesajı ekranda kalamaz).
      const merged = mergeLatestPage(messagesTokenRef.current === token ? messagesRef.current : [], data as Message[]);
      messagesTokenRef.current = token;
      writeMessages(merged.rows);
      if (merged.replaced) {
        setHasOlder(data.length >= MESSAGE_PAGE_SIZE);
        setOlderError(null);
      }
    } catch (e) {
      // WSMR-A4g: okuma hatasi "Henuz mesaj yok" ile AYNI gorunemez. Muvekkil,
      // burodan gelmis bir mesaji goremedigi halde yazisma bos saniyordu.
      writeMessages([]);
      setHasOlder(false);
      setOlderError(null);
      setLoadError(toActionErrorMessage(e, "Mesajlar yüklenemedi."));
    } finally {
      setLoading(false);
    }
  };

  /**
   * F09 R03 PR-7: en eski yüklü mesajdan ESKİ sayfayı okur ve listenin başına ekler. Salt okumadır; okundu yalnız
   * mesajın açılmasıyla kaydedilir (4d). Hata görünür olur, yüklü liste korunur.
   */
  const loadOlder = async () => {
    const token = localStorage.getItem("portal_token");
    const oldest = messagesRef.current[0];
    if (!token || !oldest || !mountedRef.current || olderInFlightRef.current) return;
    if (messagesTokenRef.current !== token) {
      writeMessages([]);
      setHasOlder(false);
      void fetchMessages();
      return;
    }
    olderInFlightRef.current = true;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const res = await fetch(portalApiUrl(`/api/portal/messages?before=${encodeURIComponent(oldest.id)}`), {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (checkSessionRejection(res, token) !== "NOT_REJECTED") return;
      if (!res.ok) throw new Error(`OLDER_MESSAGES_HTTP_${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error("MALFORMED_MESSAGE_LIST");
      // Yanıt beklerken oturum ya da liste değiştiyse (yenileme / hata) bayat sayfa listeye yazılmaz.
      if (!mountedRef.current || localStorage.getItem("portal_token") !== token) return;
      if (messagesTokenRef.current !== token || messagesRef.current[0]?.id !== oldest.id) return;
      const known = new Set(messagesRef.current.map(row => row.id));
      const older = (data as Message[]).filter(row => !known.has(row.id));
      writeMessages([...older, ...messagesRef.current]);
      setHasOlder(data.length >= MESSAGE_PAGE_SIZE);
    } catch (e) {
      if (mountedRef.current && localStorage.getItem("portal_token") === token) {
        setOlderError(toActionErrorMessage(e, "Daha eski mesajlar yüklenemedi."));
      }
    } finally {
      olderInFlightRef.current = false;
      if (mountedRef.current) setLoadingOlder(false);
    }
  };

  const markAsRead = async (message: Message) => {
    const token = localStorage.getItem("portal_token");
    if (!token || !mountedRef.current || readInFlightRef.current.has(message.id)) return;
    if (messagesTokenRef.current !== token) {
      writeMessages([]);
      void fetchMessages();
      return;
    }
    if (message.senderType !== "OFFICE" || message.isRead) return;
    readInFlightRef.current.add(message.id);
    try {
      const res = await fetch(portalApiUrl("/api/portal/messages/mark-read"), {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: message.id }),
      });
      if (checkSessionRejection(res, token) !== "NOT_REJECTED") return;
      if (!res.ok) throw new Error(`MARK_READ_HTTP_${res.status}`);
      const result = await res.json();
      if (result?.success !== true) throw new Error("MALFORMED_READ_RESULT");
      if (!mountedRef.current || localStorage.getItem("portal_token") !== token) return;
      writeMessages(messagesRef.current.map(row => row.id === message.id ? { ...row, isRead: true } : row));
      setReadErrors(prev => { const next = { ...prev }; delete next[message.id]; return next; });
    } catch {
      if (mountedRef.current && localStorage.getItem("portal_token") === token) {
        setReadErrors(prev => ({ ...prev, [message.id]: "Mesaj açıldı; okunma kaydı kaydedilemedi." }));
      }
    } finally {
      readInFlightRef.current.delete(message.id);
    }
  };

  const handleSend = async () => {
    if (!newMessage.trim()) return;
    const token = localStorage.getItem("portal_token");
    if (!token) return;

    setSending(true);
    setSendError(null);
    try {
      const res = await fetch(portalApiUrl("/api/portal/messages"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: newMessage }),
      });

      // Oturum reddinde yönlendirme başlar. Bayat rette mesaj GÖNDERİLMEDİ — hata görünür kalır.
      if (checkSessionRejection(res, token) === "REJECTED") return;
      if (!res.ok) throw new Error(`SEND_MESSAGE_HTTP_${res.status}`);
      setNewMessage("");
      void fetchMessages();
    } catch (e) {
      // WSMR-A4g · SESSIZ GONDERIM HATASI KALDIRILDI.
      //
      // Eski hâlde `res.ok` degilse HICBIR SEY yapilmiyordu: hata gorunmuyor,
      // "Gonder" dugmesi normale donuyordu. Muvekkil burosuna hic ulasmayan bir
      // mesaji gonderilmis sanabilirdi. Metin KORUNUR (kaybolmaz) ve hata
      // gorunur olur; yeniden gonderme kullanicinin acik eylemidir.
      setSendError(toActionErrorMessage(e, "Mesaj gönderilemedi."));
    } finally {
      setSending(false);
    }
  };

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  if (loading || sessionRejected) {
    return <div className="flex items-center justify-center h-64"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>;
  }

  return (
    <div className="h-[calc(100vh-200px)] flex flex-col">
      <div className="flex items-center gap-2 mb-4">
        <MessageCircle className="h-5 w-5 text-blue-600" />
        <h1 className="text-xl font-semibold">Mesajlar</h1>
      </div>

      {/* Mesaj Listesi */}
      <div className="flex-1 bg-white rounded-lg border overflow-hidden flex flex-col">
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {loadError ? (
            /* WSMR-A4g: yukleme HATASI "Henuz mesaj yok" ile ayni gorunemez. */
            <div className="text-center py-12" role="alert">
              <p className="text-sm font-medium text-red-600">{loadError}</p>
              <button
                type="button"
                onClick={() => void fetchMessages()}
                className="mt-2 text-xs text-blue-600 underline hover:text-blue-800"
              >
                Tekrar dene
              </button>
            </div>
          ) : messages.length === 0 ? (
            <div className="text-center py-12 text-gray-500">
              <MessageCircle className="h-12 w-12 mx-auto mb-3 text-gray-300" />
              <p>Henüz mesaj yok</p>
              <p className="text-sm">Büronuza mesaj göndermek için aşağıdaki alanı kullanın</p>
            </div>
          ) : (
            <>
            {(hasOlder || olderError) && (
              /* F09 R03 PR-7: ilk sayfa en yeni mesajlardır; eskiler istenince okunur. */
              <div className="text-center">
                {olderError && <p role="alert" className="mb-1 text-xs text-red-700">{olderError}</p>}
                <button
                  type="button"
                  onClick={() => void loadOlder()}
                  disabled={loadingOlder}
                  className="text-xs text-blue-600 underline hover:text-blue-800 disabled:opacity-50"
                >
                  {loadingOlder ? "Yükleniyor..." : "Daha eski mesajları göster"}
                </button>
              </div>
            )}
            {messages.map((msg) => (
              <div key={msg.id} className={`flex ${msg.senderType === "CLIENT" ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[70%] rounded-lg p-3 ${msg.senderType === "CLIENT" ? "bg-blue-600 text-white" : "bg-gray-100 text-gray-900"}`}>
                  <div className="flex items-center gap-2 mb-1">
                    {msg.senderType === "CLIENT" ? (
                      <User className="h-3 w-3" />
                    ) : (
                      <Building2 className="h-3 w-3" />
                    )}
                    <span className="text-xs opacity-75">{msg.senderName}</span>
                  </div>
                  {msg.senderType === "OFFICE" ? (
                    <details onToggle={event => { if (event.currentTarget.open) void markAsRead(msg); }}>
                      <summary className="cursor-pointer text-sm">Mesajı aç</summary>
                      <p className="text-sm whitespace-pre-wrap">{msg.content}</p>
                      {readErrors[msg.id] && <div role="alert" className="text-xs text-red-700">
                        {readErrors[msg.id]} <button type="button" onClick={() => void markAsRead(msg)} className="underline">Okunmayı yeniden kaydet</button>
                      </div>}
                    </details>
                  ) : <p className="text-sm whitespace-pre-wrap">{msg.content}</p>}
                  <p className={`text-xs mt-1 ${msg.senderType === "CLIENT" ? "text-blue-200" : "text-gray-400"}`}>
                    {new Date(msg.createdAt).toLocaleString("tr-TR")}
                  </p>
                </div>
              </div>
            ))}
            </>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Mesaj Gönderme */}
        <div className="border-t p-3">
          {sendError && (
            <div role="alert" className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {sendError}
            </div>
          )}
          <div className="flex gap-2">
            <textarea
              value={newMessage}
              onChange={(e) => setNewMessage(e.target.value)}
              onKeyPress={handleKeyPress}
              placeholder="Mesajınızı yazın..."
              maxLength={5000} /* F09 R03 PR-6: sunucudaki üst sınırla aynı (API: PORTAL_MESSAGE_MAX_LENGTH) */
              className="flex-1 border rounded-lg px-3 py-2 resize-none"
              rows={2}
            />
            <button
              onClick={handleSend}
              disabled={sending || !newMessage.trim()}
              className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 flex items-center gap-2"
            >
              <Send className="h-4 w-4" />
              {sending ? "..." : "Gönder"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
