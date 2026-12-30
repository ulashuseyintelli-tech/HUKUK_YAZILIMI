'use client';

/**
 * ClientProfile — Müvekkil detay shell (Task 4A rebind).
 *
 * REBIND: eski sürüm sahte `'REAL'|'LEGAL'` enum + API hatasında DEMO mock veriye düşüyordu
 * (gerçek entegrasyonu maskeliyordu). Artık kanonik `Client` (@/lib/api/client.types) + YALNIZ gerçek veri:
 *   - api.getClient(id)  → kimlik/iletişim/adres + powerOfAttorneys (POA sekmesi)
 *   - api.getClientCases(clientId) → Dosyalar sekmesi (findOne cases içermez; ortak alacaklı olunan dosyalar dahil)
 * v1 sekmeleri: Genel · Kimlik & İletişim · Dosyalar · Vekalet · Portal · Bilgi Talepleri ·
 * İstihbarat · Intake · İşlemler · Aktivite. Bilgi Talepleri (ClientInfoRequest) = legacy/email
 * adapter kanalı, İstihbarat/Intake canonical'dır (kör merge yok; bkz. client-info-requests-tab.tsx).
 * Portal sekmesi artık create/disable de yapar (A2B, Task 10A üstüne) — legacy PortalAccessModal
 * (settings/clients) silinmedi, ayrıca kalır.
 * Muhasebe/Banka ayrı kapsamdır.
 * Mock fallback YOK; hata/boş durumları açıkça gösterilir.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  User,
  Building,
  Landmark,
  Phone,
  Mail,
  MapPin,
  FileText,
  FileCheck,
  Loader2,
  ExternalLink,
  Upload,
  CheckCircle,
  AlertCircle,
} from 'lucide-react';
import { api } from '@/lib/api';
import { toActionErrorMessage } from '@/lib/action-error';
import { clientReadDeniedText } from './client-read-denied';
import type { Client } from '@/lib/api/client.types';
import { ClientActivityTab } from '@/components/client/client-activity-tab';
import { ClientActionsTab } from '@/components/client/client-actions-tab';
import { ClientIntelligenceTab } from '@/components/client/client-intelligence-tab';
import { ClientIntakeTab } from '@/components/client/client-intake-tab';
import { ClientInfoRequestsTab } from '@/components/client/client-info-requests-tab';
import { ClientPortalTab } from '@/components/client/client-portal-tab';
import { ClientAddressSection } from '@/components/client/client-address-section';
import { ClientRightPanel } from '@/components/client/client-right-panel';
import {
  clientDisplayName,
  clientIdentity,
  clientPrimaryAddress,
  clientPrimaryEmail,
  clientPrimaryPhone,
  clientResolvedAddress,
  clientTypeKind,
  clientTypeLabel,
} from '@/lib/client-display';
import { RECOVERY_HIDDEN_REASON, RECOVERY_HIDDEN_VALUE } from '@/lib/recovery-scope';

interface ClientCaseRow {
  id: string;
  fileNumber?: string | null;
  caseStatus?: string | null;
  /** FINAL-R01 B13-b-fx: dosyanın para birimi kodu (sunucu satırda döner); tutarlar bu kodla biçimlenir, çevrilmez. */
  currency?: string | null;
  /** null: kalemler birden çok para biriminde; tutarlar `claimTotals`ta ayrı ayrı. */
  totalClaim?: number | null;
  claimTotals?: Array<{ currency: string; total: number }> | null;
  totalCollected?: number | null;
  /** Soru 61: tahsilat görüntüleyene kapalı; tutar null gelir, sıfır değildir. */
  recoveryHidden?: boolean;
  /** CL-R06: müvekkilin bu dosyadaki rolü (ortak alacaklı etiketi için). */
  clientRole?: 'ALACAKLI' | 'ORTAK_ALACAKLI' | null;
  /** D05-3: dosyanın birden çok alacaklısı var; tutarlar "Dosya toplamı" diye etiketlenir (pay hesaplanmaz). */
  hasMultipleCreditors?: boolean | null;
}

/** Dosyalar sekmesinin tek istekte okuduğu satır sayısı; sayaçlar bu sınırla KESİLMEZ (sunucu `total`). */
const CLIENT_CASES_PAGE_LIMIT = 100;

interface ClientPoaRow {
  id: string;
  notaryName?: string | null;
  notaryCity?: string | null;
  journalNo?: string | null;
  poaNumber?: string | null;
  dateIssued?: string | null;
  isLimited?: boolean | null;
  validUntil?: string | null;
  status?: string | null;
  fileSize?: number | null;
  mimeType?: string | null;
}

/**
 * OWN-11 (CLIENT-OWN-11-WORKSPACE-URL-CONTRACT-I01) — KANONİK SEKME ALLOWLIST'İ.
 *
 * TEK kaynak: sekme kimlikleri, sıra ve doğrulama YALNIZ burada tanımlanır; başka hiçbir kod
 * yolunda geçerli-sekme listesi ÇOĞALTILMAZ (owner §5). Sıra kanoniktir (D12) — dizinin sırası
 * hem sekme çubuğunun render sırası hem de klavye ileri/geri gezinme sırasıdır.
 */
export const CLIENT_WORKSPACE_TAB_IDS = [
  'overview',
  'identity',
  'cases',
  'poa',
  'portal',
  'info-requests',
  'intelligence',
  'intake',
  'actions',
  'activity',
] as const;

type TabId = (typeof CLIENT_WORKSPACE_TAB_IDS)[number];

/** D11: varsayılan sekme. Geçerli bir `?tab=` değeri bunu EZER. */
export const CLIENT_WORKSPACE_DEFAULT_TAB: TabId = 'overview';

export function isClientWorkspaceTabId(value: string | null | undefined): value is TabId {
  return !!value && (CLIENT_WORKSPACE_TAB_IDS as readonly string[]).includes(value);
}

/**
 * D14: bilinmeyen/boş/geçersiz `?tab=` değeri GÜVENLE varsayılana düşer — 404/403 ÜRETMEZ.
 * Sekme bir kaynak değil görünüm durumudur; bozuk bir link kullanıcıyı çıkmaza sokmamalıdır.
 */
export function resolveClientWorkspaceTab(raw: string | null | undefined): TabId {
  return isClientWorkspaceTabId(raw) ? raw : CLIENT_WORKSPACE_DEFAULT_TAB;
}

interface ClientProfileProps {
  clientId: string;
}

/**
 * FINAL-R01 B13-b-fx — dosya satırı tutarı dosyanın KENDİ para birimi koduyla biçimlenir (çeviri / toplama yok).
 * Kod gelmeyen satır bugünkü gibi TL biçimindedir. Tanınmayan kod TL simgesine DÜŞMEZ: tutar koduyla birlikte yazılır.
 */
const fmtCaseAmount = (n?: number | null, currency?: string | null) => {
  const amount = Number(n || 0);
  const code = currency || 'TRY';
  try {
    return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: code }).format(amount);
  } catch {
    return `${new Intl.NumberFormat('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)} ${code}`;
  }
};

/** FINAL R01 D05-3 (owner kararı: B): çok alacaklı dosyada tutar müvekkilin payı değil, dosyanın bütünüdür. */
const caseTotalLabel = <span className="text-xs font-normal text-gray-500"> Dosya toplamı</span>;

const fmtDate = (d?: string | null) => {
  if (!d) return '—';
  const dt = new Date(d);
  return isNaN(dt.getTime()) ? '—' : dt.toLocaleDateString('tr-TR');
};


const fmtFileSize = (n?: number | null) => {
  if (!n || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};

const poaFileMeta = (fileSize?: number | null, mimeType?: string | null) =>
  [fmtFileSize(fileSize), mimeType || ''].filter(Boolean).join(' · ');
const statusColor = (s?: string | null) => {
  const up = (s || '').toUpperCase();
  const map: Record<string, string> = {
    DERDEST: 'bg-blue-100 text-blue-700',
    ISLEMDE: 'bg-yellow-100 text-yellow-700',
    HITAM: 'bg-green-100 text-green-700',
    ACTIVE: 'bg-green-100 text-green-700',
    EXPIRED: 'bg-red-100 text-red-700',
    REVOKED: 'bg-gray-100 text-gray-700',
    PENDING: 'bg-yellow-100 text-yellow-700',
  };
  return map[up] || 'bg-gray-100 text-gray-700';
};

export function ClientProfile({ clientId }: ClientProfileProps) {
  const [client, setClient] = useState<Client | null>(null);
  const [cases, setCases] = useState<ClientCaseRow[]>([]);
  // CL-R06: sayaç ve "Dosya" kartı sunucunun `total` değerini gösterir (liste sayfa sınırıyla kesilse de).
  const [casesTotal, setCasesTotal] = useState<number | null>(null);
  // WSMR-A4m: dosya listesi okunamadiysa GORUNUR olur; "bagli dosya yok"
  // ile "okunamadi" KARISTIRILMAZ.
  const [casesError, setCasesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // OWN-11 / D02+D03: aktif sekme kanonik olarak URL'den gelir (`/clients/:id?tab=<tabId>`).
  //
  // URL TEK OTORİTEDİR: `urlTab` her render'da query'den yeniden çözülür ve aşağıdaki effect
  // görsel durumu ona EŞİTLER — yani URL ile görsel durum AYRIŞAMAZ (owner §13). Yanında
  // tutulan local state yalnız ANLIK görsel tepki içindir: kullanıcı sekmeye bastığında
  // panel router turunu beklemeden değişir. `selectTab` ikisini TEK adımda günceller.
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const rawTabParam = searchParams.get('tab');
  const urlTab = resolveClientWorkspaceTab(rawTabParam);
  const [tab, setTabState] = useState<TabId>(urlTab);

  // D04 (refresh) + D05 (geri/ileri): URL hangi sekmeyi işaret ediyorsa görünen sekme odur.
  useEffect(() => {
    setTabState(urlTab);
  }, [urlTab]);

  /** Mevcut (sekme dışı) query parametrelerini KORUYARAK hedef sekmenin href'ini üretir. */
  const buildTabHref = useCallback(
    (nextTab: TabId) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set('tab', nextTab);
      return `${pathname}?${params.toString()}`;
    },
    [pathname, searchParams],
  );

  /**
   * D05: KULLANICI kaynaklı sekme değişimi `push` kullanır — geri/ileri sekme geçmişinde
   * gezinsin. (Aşağıdaki normalizasyon `replace` kullanır; ikisi bilinçli olarak farklıdır.)
   */
  const selectTab = useCallback(
    (nextTab: TabId) => {
      if (nextTab === tab) return;
      setTabState(nextTab);
      router.push(buildTabHref(nextTab), { scroll: false });
    },
    [buildTabHref, router, tab],
  );

  /**
   * D14 normalizasyonu: `?tab=` VARSA ama geçersizse URL sessizce varsayılana çekilir.
   * `replace` kullanılır — geçmişe kayıt EKLEMEZ (aksi halde geri tuşu bozuk değere döner,
   * owner §8'in yasakladığı geçmiş döngüsü oluşurdu). Parametre HİÇ YOKSA dokunulmaz:
   * temiz `/clients/:id` URL'i gereksiz yere `?tab=overview`'e ÇEVRİLMEZ.
   */
  useEffect(() => {
    if (rawTabParam === null || isClientWorkspaceTabId(rawTabParam)) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', CLIENT_WORKSPACE_DEFAULT_TAB);
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  }, [pathname, rawTabParam, router, searchParams]);

  // D12/§12: klavye gezinme sırası KANONİK allowlist sırasıdır — sekme çubuğunun kendi
  // dizisinden bağımsız tek kaynak (liste iki yerde ÇOĞALTILMAZ).
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const activeTabIndex = useMemo(
    () => CLIENT_WORKSPACE_TAB_IDS.indexOf(tab),
    [tab],
  );

  /**
   * §12 — WAI-ARIA tabs pattern'inin eksik kalan klavye yarısı. Mevcut roving `tabIndex`
   * zaten vardı ama onu kullanacak işleyici YOKTU. ArrowLeft/ArrowRight SARAR (wrap);
   * Home/End uçlara gider. Seçim değişince odak yeni sekmeye taşınır VE URL güncellenir
   * (D05: `selectTab` → `push`, yani klavyeyle yapılan geçiş de geçmişe yazılır).
   */
  const handleTabKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      const total = CLIENT_WORKSPACE_TAB_IDS.length;
      let nextIndex: number | null = null;
      if (event.key === 'ArrowRight') nextIndex = (activeTabIndex + 1) % total;
      else if (event.key === 'ArrowLeft') nextIndex = (activeTabIndex - 1 + total) % total;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = total - 1;
      if (nextIndex === null) return;

      event.preventDefault();
      const nextTab = CLIENT_WORKSPACE_TAB_IDS[nextIndex];
      tabRefs.current[nextTab]?.focus();
      selectTab(nextTab);
    },
    [activeTabIndex, selectTab],
  );

  const loadClient = useCallback(async () => {
    const res = await api.getClient(clientId);
    return (res?.data ?? null) as Client | null;
  }, [clientId]);

  // ClientAddress-4: adres CRUD sonrası hafif yenileme — tam sayfa loading/error state'ini
  // tetiklemez, mevcut tab konumu ve diğer alanlar korunur.
  const refreshClient = async () => {
    try {
      const c = await loadClient();
      setClient(c);
    } catch (error) {
      setClient(null);
      setError(clientReadDeniedText(error) ?? toActionErrorMessage(error, 'Müvekkil yüklenemedi.'));
    }
  };

  /**
   * WSMR-A4m · Dosyalar ayrı endpoint (findOne cases döndürmez).
   * CL-R06 (F06 R03 PR-6): GET /clients/:clientId/cases — müvekkilin ortak alacaklı olduğu dosyalar da gelir
   * (eski GET /cases?clientId yalnız birincil müvekkile bakıyordu).
   *
   * Okuma başarısız olursa eski hâlde `setCases([])` "Bağlı dosya bulunamadı"
   * render'ini TETİKLİYORDU — müvekkilin dosyaları OLDUĞU hâlde okunamadığında
   * boşmuş gibi görünüyordu. Artık hata AYRI durumda tutulur; liste boşaltılmaz
   * (önceki doğrulanmış veri varsa korunur), görünür hata + salt-okuma retry
   * sunulur. `retry` true ise yalnız BU okuma tekrarlanır — müvekkil verisi
   * yeniden çekilmez.
   */
  const loadCases = async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setCasesError(null);
    try {
      const caseRes = await api.getClientCases(clientId, { limit: CLIENT_CASES_PAGE_LIMIT });
      const list = caseRes?.cases as ClientCaseRow[] | undefined;
      if (!Array.isArray(list) || typeof caseRes?.total !== 'number') throw new Error('MALFORMED_CASE_LIST');
      setCases(list);
      setCasesTotal(caseRes.total);
      setCasesError(null);
    } catch (caseErr) {
      setCasesError(toActionErrorMessage(caseErr, 'Dosyalar yüklenemedi.'));
    }
  };

  useEffect(() => {
    let active = true;
    (async () => {
      setLoading(true);
      setError(null);
      setClient(null);
      setCases([]);
      setCasesTotal(null);
      setCasesError(null);
      try {
        const c = await loadClient();
        if (active) setClient(c);
        if (active) await loadCases({ silent: true });
      } catch (e: any) {
        if (active) setError(clientReadDeniedText(e) ?? (e?.message || 'Müvekkil yüklenemedi'));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [clientId, loadClient]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="h-7 w-7 animate-spin text-gray-400" />
      </div>
    );
  }
  if (error) {
    return (
      <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-center text-sm text-red-700">
        {error}
      </div>
    );
  }
  if (!client) {
    return (
      <div className="rounded-xl border bg-white py-12 text-center text-gray-500">
        <Building className="h-10 w-10 mx-auto mb-3 opacity-30" />
        <p>Müvekkil bulunamadı</p>
      </div>
    );
  }

  const kind = clientTypeKind(client.type);
  const ident = clientIdentity(client);
  const phone = clientPrimaryPhone(client);
  const email = clientPrimaryEmail(client);
  // VER-02: header ve Adres sekmesi AYNI kaynaktan çözer (eskiden header düz kolonları,
  // sekme yapısal satırları okuyordu → aynı ekranda iki farklı adres görünebiliyordu).
  const resolvedAddress = clientResolvedAddress(client);
  const address = resolvedAddress.text;
  // Adres sekmesinin `addresses=[]` durumunda göstereceği AÇIK legacy fallback'i (yapısal satır
  // varsa sekme kendi satırlarını listeler, bu değer kullanılmaz).
  const legacyFallbackAddress = clientPrimaryAddress(client);
  const poas = (Array.isArray(client.powerOfAttorneys)
    ? client.powerOfAttorneys
    : []) as unknown as ClientPoaRow[];
  const HeadIcon = kind === 'COMPANY' ? Building : kind === 'PUBLIC' ? Landmark : User;

  const tabs: { id: TabId; label: string; count?: number }[] = [
    { id: 'overview', label: 'Genel' },
    { id: 'identity', label: 'Kimlik & İletişim' },
    // Okuma hatasında doğrulanmış sayı yoksa sayaç GÖSTERİLMEZ ("0" dosya yok demektir; kart "—" gösterir).
    { id: 'cases', label: 'Dosyalar', count: casesError && casesTotal === null ? undefined : casesTotal ?? cases.length },
    { id: 'poa', label: 'Vekalet', count: poas.length },
    { id: 'portal', label: 'Portal' },
    { id: 'info-requests', label: 'Bilgi Talepleri' },
    { id: 'intelligence', label: 'İstihbarat' },
    { id: 'intake', label: 'Intake' },
    { id: 'actions', label: 'İşlemler' },
    { id: 'activity', label: 'Aktivite' },
  ];
  const activeTabPanelId = `client-profile-${clientId}-${tab}-panel`;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white rounded-xl border p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
          <div className="w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center">
            <HeadIcon className="h-8 w-8 text-blue-600" />
          </div>
          <div className="flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xl font-bold">{clientDisplayName(client)}</h2>
              <span className="px-2 py-0.5 rounded text-xs bg-gray-100 text-gray-700">
                {clientTypeLabel(client.type)}
              </span>
            </div>
            <p className="text-gray-500 text-sm mt-1">
              {ident.label}: {ident.value || '—'}
            </p>
            <div className="flex items-center gap-4 mt-3 text-sm text-gray-600 flex-wrap">
              {phone && (
                <span className="flex items-center gap-1">
                  <Phone className="h-4 w-4" />
                  {phone}
                </span>
              )}
              {email && (
                <span className="flex items-center gap-1">
                  <Mail className="h-4 w-4" />
                  {email}
                </span>
              )}
            </div>
            {address && (
              <p className="text-sm text-gray-500 mt-2 flex items-center gap-1">
                <MapPin className="h-4 w-4" />
                {address}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
        {/* Tabs */}
        <div className="order-1 min-w-0 overflow-hidden rounded-xl border bg-white">
          <div className="flex overflow-x-auto border-b" role="tablist" aria-label="Client workspace sections">
          {tabs.map((t) => (
            <button
              key={t.id}
              id={`client-profile-${clientId}-${t.id}-tab`}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              aria-controls={`client-profile-${clientId}-${t.id}-panel`}
              tabIndex={tab === t.id ? 0 : -1}
              ref={(node) => {
                tabRefs.current[t.id] = node;
              }}
              onClick={() => selectTab(t.id)}
              onKeyDown={handleTabKeyDown}
              className={`flex items-center gap-2 px-4 py-3 text-sm font-medium border-b-2 -mb-px whitespace-nowrap ${
                tab === t.id
                  ? 'border-blue-600 text-blue-600'
                  : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {t.label}
              {typeof t.count === 'number' && (
                <span className="px-1.5 py-0.5 bg-gray-100 rounded text-xs">{t.count}</span>
              )}
            </button>
          ))}
        </div>

        <div id={activeTabPanelId} role="tabpanel" aria-labelledby={`client-profile-${clientId}-${tab}-tab`} className="min-w-0 p-4">
          {/* Genel */}
          {tab === 'overview' && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <OverviewCard icon={<FileText className="h-3.5 w-3.5" />} label="Dosya" value={casesError ? '—' : String(casesTotal ?? cases.length)} />
              <OverviewCard icon={<FileCheck className="h-3.5 w-3.5" />} label="Vekalet" value={String(poas.length)} />
              <OverviewCard icon={<Phone className="h-3.5 w-3.5" />} label="Telefon" value={phone || '—'} />
              <OverviewCard icon={<Mail className="h-3.5 w-3.5" />} label="E-posta" value={email || '—'} />
            </div>
          )}

          {/* Kimlik & İletişim */}
          {tab === 'identity' && (
            <div className="space-y-6">
              <Section title="Kimlik">
                <Field label="Görünen Ad" value={clientDisplayName(client)} />
                <Field label="Tür" value={clientTypeLabel(client.type)} />
                <Field label={ident.label} value={ident.value || '—'} />
                {kind === 'PERSON' ? (
                  <Field label="Uyruk" value={client.nationality || (client.isForeigner ? 'Yabancı' : '—')} />
                ) : (
                  <Field label="Şirket Türü" value={client.companyType || '—'} />
                )}
              </Section>

              <Section title="İletişim Kanalları">
                {client.contacts && client.contacts.length > 0 ? (
                  <div className="col-span-full space-y-2">
                    {client.contacts.map((ch) => (
                      <div key={ch.id} className="flex items-center gap-3 text-sm">
                        <span className="text-gray-400 w-28 shrink-0">
                          {ch.type}
                          {ch.isPrimary ? ' ★' : ''}
                        </span>
                        <span className="text-gray-700">{ch.value}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="col-span-full text-sm text-gray-500">İletişim kanalı kayıtlı değil.</p>
                )}
              </Section>

              <Section title="Adres">
                <ClientAddressSection
                  clientId={clientId}
                  addresses={client.addresses ?? []}
                  fallbackAddress={legacyFallbackAddress}
                  onChanged={refreshClient}
                />
              </Section>
            </div>
          )}

          {/* Dosyalar */}
          {tab === 'cases' && (
            <div className="space-y-3">
              {casesError ? (
                /* WSMR-A4m: okuma HATASI "bağlı dosya bulunamadı" ile AYNI görünemez. */
                <div className="text-center py-6" role="alert">
                  <p className="text-sm font-medium text-red-600">{casesError}</p>
                  <button
                    type="button"
                    onClick={() => loadCases()}
                    className="mt-1 text-xs text-blue-600 underline hover:text-blue-800"
                  >
                    Tekrar dene
                  </button>
                </div>
              ) : cases.length === 0 ? (
                <p className="text-center py-6 text-gray-500">Bağlı dosya bulunamadı</p>
              ) : (
                <>
                {casesTotal !== null && casesTotal > cases.length && (
                  <p className="text-xs text-gray-500">
                    Toplam {casesTotal} dosyadan ilk {cases.length} tanesi gösteriliyor.
                  </p>
                )}
                {cases.map((c) => (
                  <div key={c.id} className="p-4 border rounded-lg hover:bg-gray-50">
                    <div className="flex items-start justify-between">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/cases/${c.id}`}
                          className="font-medium text-blue-600 hover:underline flex items-center gap-1"
                        >
                          {c.fileNumber || c.id}
                          <ExternalLink className="h-3 w-3" />
                        </Link>
                        {c.clientRole === 'ORTAK_ALACAKLI' && (
                          <span className="px-2 py-0.5 rounded text-xs bg-indigo-50 text-indigo-700">Ortak alacaklı</span>
                        )}
                      </div>
                      {c.caseStatus && (
                        <span className={`px-2 py-0.5 rounded text-xs ${statusColor(c.caseStatus)}`}>
                          {c.caseStatus}
                        </span>
                      )}
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-4 text-sm">
                      <div>
                        <p className="text-gray-500">Toplam Alacak</p>
                        <p className="font-medium">
                          {c.totalClaim == null && c.claimTotals?.length
                            ? c.claimTotals.map((line) => fmtCaseAmount(line.total, line.currency)).join(' + ')
                            : fmtCaseAmount(c.totalClaim, c.currency)}
                          {c.hasMultipleCreditors && caseTotalLabel}
                        </p>
                      </div>
                      <div>
                        <p className="text-gray-500">Tahsil Edilen</p>
                        <p className="font-medium text-green-600">
                          {c.recoveryHidden ? <span className="text-gray-500">{RECOVERY_HIDDEN_VALUE}</span> : fmtCaseAmount(c.totalCollected, c.currency)}
                          {!c.recoveryHidden && c.hasMultipleCreditors && caseTotalLabel}
                        </p>
                        {c.recoveryHidden && <p className="text-xs text-gray-500">{RECOVERY_HIDDEN_REASON}</p>}
                      </div>
                    </div>
                  </div>
                ))}
                </>
              )}
            </div>
          )}

          {/* Vekalet */}
          {tab === 'poa' && (
            <div className="space-y-3">
              {poas.length === 0 ? (
                <p className="text-center py-6 text-gray-500">Vekalet bulunamadı</p>
              ) : (
                poas.map((poa) => (
                  <PoaUploadCard key={poa.id} clientId={clientId} poa={poa} onUploaded={refreshClient} />
                ))
              )}
            </div>
          )}

          {/* Portal */}
          {tab === 'portal' && (
            <ClientPortalTab
              clientId={clientId}
              hasPortalAccess={client.hasPortalAccess}
              portalUser={client.portalUser}
              onChanged={refreshClient}
            />
          )}

          {/* Bilgi Talepleri */}
          {tab === 'info-requests' && <ClientInfoRequestsTab clientId={clientId} cases={cases} />}

          {/* İstihbarat */}
          {tab === 'intelligence' && <ClientIntelligenceTab cases={cases} />}

          {/* Intake */}
          {tab === 'intake' && <ClientIntakeTab cases={cases} />}

          {/* İşlemler */}
          {tab === 'actions' && <ClientActionsTab clientId={clientId} onNavigateActivity={() => selectTab('activity')} />}

          {/* Aktivite */}
          {tab === 'activity' && <ClientActivityTab clientId={clientId} />}
          </div>
        </div>

        <ClientRightPanel
          clientId={clientId}
          onNavigateActions={() => selectTab('actions')}
          onNavigateActivity={() => selectTab('activity')}
        />
      </div>
    </div>
  );
}

function PoaUploadCard({ clientId, poa, onUploaded }: { clientId: string; poa: ClientPoaRow; onUploaded: () => Promise<void> }) {
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const inputId = `poa-upload-${poa.id}`;
  const safeMeta = poaFileMeta(poa.fileSize, poa.mimeType);

  const handleUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file) return;

    setUploading(true);
    setMessage(null);
    try {
      const result = await api.uploadClientWorkspacePoaFile(clientId, poa.id, file);
      const uploadedMeta = poaFileMeta(result.fileSize, result.mimeType);
      setMessage({
        kind: 'success',
        text: uploadedMeta ? `Dosya yüklendi: ${uploadedMeta}` : 'Dosya yüklendi.',
      });
      await onUploaded();
    } catch {
      setMessage({ kind: 'error', text: 'Dosya yüklenemedi. Lütfen dosya türünü ve boyutunu kontrol edin.' });
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="p-4 border rounded-lg hover:bg-gray-50">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="font-medium">
            {[poa.notaryName, poa.notaryCity].filter(Boolean).join(' - ') || 'Vekalet'}
          </p>
          <p className="text-sm text-gray-500">
            Yevmiye No: {poa.journalNo || poa.poaNumber || '—'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {poa.isLimited && (
            <span className="px-2 py-0.5 rounded text-xs bg-orange-100 text-orange-700">
              Süreli
            </span>
          )}
          {poa.status && (
            <span className={`px-2 py-0.5 rounded text-xs ${statusColor(poa.status)}`}>
              {poa.status}
            </span>
          )}
          <input
            id={inputId}
            type="file"
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            className="sr-only"
            onChange={handleUpload}
            disabled={uploading}
            aria-label="Vekalet dosyası yükle"
          />
          <label
            htmlFor={inputId}
            className={`inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-xs font-medium ${
              uploading
                ? 'pointer-events-none border-gray-200 bg-gray-100 text-gray-400'
                : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
            }`}
          >
            {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
            {uploading ? 'Yükleniyor' : 'Dosya yükle'}
          </label>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-4 text-sm text-gray-500">
        <span>Düzenleme: {fmtDate(poa.dateIssued)}</span>
        {poa.isLimited && poa.validUntil && <span>Bitiş: {fmtDate(poa.validUntil)}</span>}
        <span>{safeMeta ? `Dosya: ${safeMeta}` : 'Dosya kayıtlı değil'}</span>
      </div>
      {message && (
        <div className={`mt-3 flex items-center gap-2 text-sm ${message.kind === 'success' ? 'text-green-700' : 'text-red-700'}`} role="status">
          {message.kind === 'success' ? <CheckCircle className="h-4 w-4" /> : <AlertCircle className="h-4 w-4" />}
          <span>{message.text}</span>
        </div>
      )}
    </div>
  );
}
function OverviewCard({ icon, label, value }: { icon: ReactNode; label: string; value: string }) {
  return (
    <div className="bg-gray-50 rounded-xl border p-4">
      <div className="flex items-center gap-2 text-xs text-gray-500 mb-1">
        {icon}
        {label}
      </div>
      <p className="text-base font-semibold truncate" title={value}>
        {value}
      </p>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-gray-700 mb-2">{title}</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3">{children}</div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs text-gray-500">{label}</p>
      <p className="text-sm text-gray-800">{value}</p>
    </div>
  );
}
