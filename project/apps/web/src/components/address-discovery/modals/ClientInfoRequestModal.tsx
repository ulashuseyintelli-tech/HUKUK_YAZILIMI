'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button, Spinner } from '@hukuk/ui';
import { X, Mail, Send } from 'lucide-react';
import { api, CreateClientInfoRequestDTO } from '@/lib/api';
import {
  addressDiscoveryApi,
  describeClientInfoRequestSendFailure,
  type ClientInfoRequestSendFailure,
} from '@/lib/api/address-discovery';

// F08 R03 (§3.5): varsayılan alıcının okuma durumu. `loaded` = sunucunun seçeceği adres alana
// yazıldı; `none` = kayıtlı adres yok; `error` = okunamadı (alan sessizce doldurulmaz).
type RecipientDefaultState = 'idle' | 'loading' | 'loaded' | 'none' | 'error' | 'denied';

interface ClientInfoRequestModalProps {
  open: boolean;
  onClose: () => void;
  caseId: string;
  clientId?: string;
  clientEmail?: string;
  debtorId?: string;
  debtorName?: string;
  onSuccess?: () => void;
}

export function ClientInfoRequestModal({
  open,
  onClose,
  caseId,
  clientId,
  clientEmail = '',
  debtorId,
  debtorName,
  onSuccess,
}: ClientInfoRequestModalProps) {
  const fieldId = useId();
  const [loading, setLoading] = useState(false);
  // F08 R03 PR-2: gönderim hatası satır içinde gösterilir. E-posta alıcıya ulaşmış olabilecekse
  // (belirsiz sonuç / gönderildi ama kaydedilemedi) aynı pencereden yeniden gönderim KAPANIR.
  const [failure, setFailure] = useState<ClientInfoRequestSendFailure | null>(null);
  const resendLocked = failure?.kind === 'indeterminate' || failure?.kind === 'sent_not_recorded';
  // Pencere bağlı kalır (kapatılınca sökülmez): yeniden açılışta eski KESİN hata metni yeni
  // girişimin başında durmasın. Kilitleyen sonuçlar (e-posta gitmiş olabilir) silinmez; belirsiz
  // sonuçta kilit yalnız kullanıcının bilinçli "teyit ettim" adımıyla açılır.
  useEffect(() => {
    if (!open) return;
    setFailure((current) => (current && (current.kind === 'failed' || current.kind === 'other') ? null : current));
  }, [open]);
  // YOL1 (owner GO 2026-09-06): guvenli form baglantisi VARSAYILAN OLARAK KAPALI.
  // Kapali kaldigi surece mevcut davranis (serbest metin yaniti) hicbir sekilde degismez.
  const [attachIntakeLink, setAttachIntakeLink] = useState(false);
  // F08 R03 (§3.5): alıcı alanı düz müvekkil e-postasından (`clientEmail`) DOLDURULMAZ; varsayılan,
  // sunucunun kanonik çözümleyicisinin seçeceği adrestir ve pencere her açıldığında okunur. Okuma
  // bitene kadar alan boştur. Kullanıcının yazdığı adres okuma sonucuyla değiştirilmez.
  const [emailTo, setEmailTo] = useState('');
  const [recipientDefault, setRecipientDefault] = useState<RecipientDefaultState>('idle');
  const recipientEdited = useRef(false);
  useEffect(() => {
    recipientEdited.current = false;
    setEmailTo('');
    setRecipientDefault('idle');
  }, [caseId, clientId]);
  useEffect(() => {
    if (!open) {
      // Pencere kapandı (bileşen sökülmez): bir sonraki açılış yeni bir girişimdir. Önceki girişimde
      // yazılan tek seferlik adres ve eski okuma notu taşınmaz; açılışta varsayılan yeniden okunur.
      recipientEdited.current = false;
      setEmailTo('');
      setRecipientDefault('idle');
      return;
    }
    if (!clientId || recipientEdited.current) {
      // Okuma yapılmayacak: önceki açılıştan yarım kalmış "okunuyor" durumu takılı kalmasın.
      setRecipientDefault((current) => (current === 'loading' ? 'idle' : current));
      return;
    }
    let stale = false;
    setRecipientDefault('loading');
    addressDiscoveryApi.getClientInfoRequestDefaultRecipient(caseId, clientId).then(
      (result) => {
        if (stale) return;
        const address = typeof result?.emailTo === 'string' ? result.emailTo.trim() : '';
        if (!recipientEdited.current) setEmailTo(address);
        // Kullanıcı bu arada kendi adresini yazdıysa "varsayılan alıcı" notu gösterilmez.
        setRecipientDefault(!address ? 'none' : recipientEdited.current ? 'idle' : 'loaded');
      },
      (error: unknown) => {
        if (stale) return;
        // Sessiz geri düşüş yok: alan boşaltılır (önceki açılıştan kalan varsayılan da güncel
        // sayılmaz); düz e-posta yalnız aşağıdaki etiketli öneri olarak sunulur.
        if (!recipientEdited.current) setEmailTo('');
        // 403 / 404 / 409: sunucu bu aktör + dosya + müvekkil için gönderimi de aynı kapıda reddeder;
        // kullanıcıya "yazarak gönderebilirsiniz" denmez ve düz e-posta önerilmez.
        const status = (error as { status?: unknown } | null)?.status;
        setRecipientDefault(status === 403 || status === 404 || status === 409 ? 'denied' : 'error');
      },
    );
    return () => {
      stale = true;
    };
  }, [open, caseId, clientId]);
  const editRecipient = (value: string) => {
    recipientEdited.current = true;
    setEmailTo(value);
    // Alan artık kullanıcının yazdığını taşır: "varsayılan alıcı" notu onun adresi için söylenmez.
    setRecipientDefault((current) => (current === 'loaded' || current === 'loading' ? 'idle' : current));
  };
  // Maske kalıbı taşıyan değer gönderilebilir bir adres değildir; öneri olarak sunulmaz.
  const storedEmail = clientEmail.trim().includes('*') ? '' : clientEmail.trim();
  // Okuma sürerken (kullanıcı kendi adresini yazmadıkça) gönderim kapalıdır: yeniden açılışta alanda
  // duran önceki varsayılan, taze okuma bitmeden gönderilmez.
  const recipientPending = recipientDefault === 'loading';
  const [emailSubject, setEmailSubject] = useState(
    debtorName 
      ? `${debtorName} - Borçlu Adres Bilgisi Talebi`
      : 'Borçlu Adres Bilgisi Talebi'
  );
  const [emailBody, setEmailBody] = useState(
    `Sayın Müvekkilimiz,

Takip dosyanızdaki borçlu${debtorName ? ` (${debtorName})` : ''} için güncel adres bilgisine ihtiyaç duymaktayız.

Lütfen borçlunun bildiğiniz en güncel adres bilgisini bizimle paylaşır mısınız?

Saygılarımızla`
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    
    if (!clientId) {
      alert('Müvekkil bilgisi bulunamadı');
      return;
    }
    
    if (!emailTo.trim()) {
      alert('Email adresi gerekli');
      return;
    }

    if (resendLocked || recipientPending) return;

    // Tek metin (§3.3): boş gövde sunucuda varsayılan şablona dönüşür; kullanıcının gördüğü (boş)
    // ile giden içerik ayrışmasın diye boş mesaj gönderilmez.
    if (!emailBody.trim()) {
      setFailure({ kind: 'other', allowRetry: false, text: 'Mesaj boş olamaz; gönderilecek metni yazın.' });
      return;
    }

    try {
      setLoading(true);
      setFailure(null);
      const data: CreateClientInfoRequestDTO = {
        caseId,
        clientId,
        debtorId,
        emailTo: emailTo.trim(),
        emailSubject: emailSubject.trim(),
        emailBody: emailBody.trim(),
        // Yalniz secildiginde gonderilir; kapsam (adres + iletisim), tek kullanim ve
        // gecerlilik suresi BACKEND sozlesmesindedir — arayuz bunlari kendisi belirlemez.
        ...(attachIntakeLink ? { attachIntakeLink: true } : {}),
      };
      await api.createClientInfoRequest(data);
      onSuccess?.();
      onClose();
    } catch (error: any) {
      setFailure(describeClientInfoRequestSendFailure(error));
    } finally {
      setLoading(false);
    }
  };

  if (!open) return null;

  // Show warning if clientId is missing
  if (!clientId) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center">
        <div className="fixed inset-0 bg-black/50" onClick={onClose} />
        <div className="relative bg-white rounded-lg shadow-xl w-full max-w-md mx-4 p-6">
          <div className="text-center">
            <Mail className="w-12 h-12 text-amber-400 mx-auto mb-4" />
            <h3 className="text-lg font-medium text-gray-900 mb-2">Müvekkil Bilgisi Eksik</h3>
            <p className="text-sm text-gray-500 mb-4">
              Bu dosya için müvekkil bilgisi bulunamadı. Müvekkile mail göndermek için önce dosyaya müvekkil atamanız gerekiyor.
            </p>
            <p className="text-xs text-gray-400 mb-4">
              Dosya detay sayfasında "Taraflar" bölümünden müvekkil ekleyebilirsiniz.
            </p>
            <Button onClick={onClose}>Kapat</Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/50" onClick={onClose} />
      <div className="relative bg-white rounded-lg shadow-xl w-full max-w-lg mx-4 max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b">
          <div className="flex items-center gap-2">
            <Mail className="w-5 h-5 text-blue-600" />
            <h2 className="text-lg font-semibold">Müvekkil Bilgi Talebi</h2>
          </div>
          <button onClick={onClose} className="p-1 hover:bg-gray-100 rounded">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* Email To */}
          <div>
            <label htmlFor={`${fieldId}-recipient`} className="block text-sm font-medium text-gray-700 mb-1">
              Alıcı Email *
            </label>
            <input
              id={`${fieldId}-recipient`}
              type="email"
              data-testid="client-info-request-recipient"
              value={emailTo}
              onChange={(e) => editRecipient(e.target.value)}
              className="w-full px-3 py-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="muvekkil@email.com"
              required
            />
            {recipientDefault !== 'idle' && (
              <p
                role="status"
                data-testid="client-info-request-recipient-note"
                data-recipient-state={recipientDefault}
                className={`mt-1 text-xs ${recipientDefault === 'error' || recipientDefault === 'denied' ? 'text-amber-800' : 'text-gray-500'}`}
              >
                {recipientDefault === 'loading' && 'Varsayılan alıcı okunuyor…'}
                {recipientDefault === 'loaded' &&
                  'Varsayılan alıcı müvekkilin kayıtlı iletişim e-postasıdır (otomatik gönderimle aynı adres).'}
                {recipientDefault === 'none' &&
                  'Müvekkil kartında kayıtlı e-posta adresi yok; adres eklenmeden bilgi talebi gönderilemez.'}
                {recipientDefault === 'denied' &&
                  'Bu müvekkile bu dosyadan bilgi talebi gönderilemiyor (gönderim yetkisi, dosya ilişkisi ya da müvekkilin durumu). Varsayılan alıcı okunmadı.'}
                {recipientDefault === 'error' && (
                  <>
                    Varsayılan alıcı okunamadı; alan kendiliğinden doldurulmadı. Müvekkil kartında kayıtlı
                    adresi yazarak gönderebilirsiniz.
                    {storedEmail && (
                      <>
                        {' '}
                        Müvekkil kaydındaki e-posta: {storedEmail} (birincil iletişim satırı farklı olabilir).{' '}
                        <button
                          type="button"
                          data-testid="client-info-request-use-stored-email"
                          onClick={() => editRecipient(storedEmail)}
                          className="underline"
                        >
                          Bu adresi kullan
                        </button>
                      </>
                    )}
                  </>
                )}
              </p>
            )}
            {/* F08 K3: kural ve çözümü her durumda görünür; adresin kayıtlı olup olmadığına sunucu karar verir. */}
            <p data-testid="client-info-request-recipient-rule" className="mt-1 text-xs text-gray-500">
              Yalnız müvekkil kartında kayıtlı e-posta adresine gönderilir. Başka bir adres için önce adresi{' '}
              <a href={`/settings/clients?edit=${encodeURIComponent(clientId)}`} target="_blank" rel="noopener noreferrer" className="underline">
                müvekkil kartına ekleyin
              </a>
              .
            </p>
          </div>

          {/* Subject */}
          <div>
            <label htmlFor={`${fieldId}-subject`} className="block text-sm font-medium text-gray-700 mb-1">
              Konu
            </label>
            <input
              id={`${fieldId}-subject`}
              type="text"
              value={emailSubject}
              onChange={(e) => setEmailSubject(e.target.value)}
              className="w-full px-3 py-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Body */}
          <div>
            <label htmlFor={`${fieldId}-body`} className="block text-sm font-medium text-gray-700 mb-1">
              Mesaj
            </label>
            <textarea
              id={`${fieldId}-body`}
              data-testid="client-info-request-body"
              value={emailBody}
              onChange={(e) => setEmailBody(e.target.value)}
              rows={6}
              className="w-full px-3 py-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            />
          </div>

          {/* YOL1: guvenli form baglantisi (opt-in). */}
          <div className="rounded-md border border-gray-200 bg-gray-50 p-3">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                data-testid="attach-intake-link"
                checked={attachIntakeLink}
                onChange={(e) => setAttachIntakeLink(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded"
              />
              <span className="text-sm text-gray-700">
                <strong>Güvenli form bağlantısı ekle</strong>
                <span className="block text-xs text-gray-500 mt-0.5">
                  Müvekkil, adres ve iletişim bilgilerini e-postaya yanıt yazmak yerine güvenli
                  bir form üzerinden iletebilir. Bağlantı <strong>tek kullanımlıktır</strong> ve{' '}
                  <strong>7 gün</strong> geçerlidir. Gelen yanıt inceleme kuyruğuna düşer;
                  müvekkil kaydına <strong>otomatik işlenmez</strong>.
                </span>
              </span>
            </label>
          </div>

          {debtorName && (
            <p className="text-xs text-gray-500">
              Bu talep <strong>{debtorName}</strong> borçlusu için gönderilecek.
            </p>
          )}

          {failure && (
            <p
              role="alert"
              data-testid="client-info-request-failure"
              data-failure-kind={failure.kind}
              className={`rounded border px-3 py-2 text-sm ${
                failure.kind === 'failed' || failure.kind === 'other'
                  ? 'border-red-200 bg-red-50 text-red-800'
                  : 'border-amber-200 bg-amber-50 text-amber-900'
              }`}
            >
              {failure.text}
            </p>
          )}

          {/* Belirsiz sonuçta kilit yalnız bilinçli kullanıcı adımıyla açılır; "gönderildi ama
              kaydedilemedi" sonucunda e-posta kesin gittiği için bu pencereden yeniden gönderilmez. */}
          {failure?.kind === 'indeterminate' && (
            <button
              type="button"
              data-testid="client-info-request-unlock"
              onClick={() => setFailure(null)}
              className="text-xs text-amber-900 underline"
            >
              Alıcıyla teyit ettim, e-posta ulaşmamış; kilidi kaldır
            </button>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {resendLocked ? 'Kapat' : 'İptal'}
            </Button>
            <Button type="submit" disabled={loading || resendLocked || recipientPending}>
              {loading ? <Spinner size="sm" /> : <Send className="w-4 h-4 mr-1" />}
              Gönder
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
