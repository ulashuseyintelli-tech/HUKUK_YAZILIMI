"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { runMutation, runRefreshOnly } from "@/lib/mutation-outcome";
import { useKeyedSubmitLock } from "@/lib/use-submit-lock";
import { intakeLinkDisplayStatus, intakeLinkEmailMessage, useIntakeLinkDisplayClock } from "@/lib/intake-link-presentation";
import {
  api,
  IntakeLink,
  IntakeLinkStatus,
  IntakeFieldCategory,
  CreateIntakeLinkResult,
} from "@/lib/api";

/**
 * Müvekkil Bilgi Formu Linki kartı (Faz 4.7 PR-B) — case detay sayfası.
 *
 * KAPSAM: yalnız link ÜRET / LİSTELE / İPTAL + üretim anında URL'i TEK sefer göster.
 * review / promote / field-approval / HYBRID adres YOK (ayrı PR-C/4.6c).
 *
 * Güvenlik: liste backend'den token/URL döndürmez → mevcut linkler tekrar
 * görüntülenemez (kart bunu kullanıcıya açıkça yazar). Tüm çağrılar authed
 * (lib/api.ts Bearer); tenant JWT'den, gövdede tenant taşınmaz.
 */

// Kategori → görünen etiket (PR-A public form ile aynı 9 kategori; statik, PII içermez).
const CATEGORY_LABELS: Record<IntakeFieldCategory, string> = {
  INCOME_SOURCE: "Gelir Kaynağı",
  COMMERCIAL_RELATION: "Ticari İlişki",
  FAMILY_CIRCLE: "Aile / Yakın Çevre",
  DIGITAL_FOOTPRINT: "Dijital İz (sosyal medya, web)",
  PAYMENT_HISTORY: "Tahsilat Geçmişi",
  STRATEGY: "Dosya Stratejisi",
  ADDRESS: "Adres",
  ASSET: "Varlık (araç, gayrimenkul vb.)",
  CONTACT: "İletişim (telefon, e-posta)",
};

const ALL_CATEGORIES = Object.keys(CATEGORY_LABELS) as IntakeFieldCategory[];

const STATUS_LABELS: Record<IntakeLinkStatus, string> = {
  ACTIVE: "Aktif",
  USED: "Kullanıldı",
  EXPIRED: "Süresi doldu",
  REVOKED: "İptal edildi",
};

const STATUS_CLASSES: Record<IntakeLinkStatus, string> = {
  ACTIVE: "bg-green-100 text-green-800",
  USED: "bg-slate-100 text-slate-700",
  EXPIRED: "bg-amber-100 text-amber-800",
  REVOKED: "bg-red-100 text-red-700",
};

interface CaseClientLite {
  id: string;
  name: string;
  displayName?: string;
  isActive?: boolean;
}

function clientLabel(c: CaseClientLite): string {
  return c.displayName || c.name || "Müvekkil";
}

function fmtDate(iso: string | null): string {
  if (!iso) return "süresiz";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("tr-TR");
}

/**
 * type=date ("YYYY-MM-DD") → seçilen günün YEREL sonu (23:59:59.999) → ISO.
 * Aksi halde new Date("YYYY-MM-DD") UTC gece-yarısı kabul edilir ve link yerel
 * kullanıcı için ~1 gün erken ölür (örn. İstanbul UTC+3 → günün 03:00'ünde).
 * Personelin "seçtiğim günün sonuna kadar geçerli" beklentisini karşılar.
 */
function endOfDayIso(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d, 23, 59, 59, 999).toISOString();
}

export default function IntakeLinksCard({
  caseId,
  client,
  caseClients,
}: {
  caseId: string;
  client?: CaseClientLite;
  caseClients?: { client?: CaseClientLite }[];
}) {
  // Dosyanın benzersiz + aktif müvekkilleri (RFA-010: pasif olanlar dışlanır).
  const clientOptions = useMemo(() => {
    const map = new Map<string, CaseClientLite>();
    if (client) map.set(client.id, client);
    (caseClients ?? []).forEach((cc) => {
      if (cc.client) map.set(cc.client.id, cc.client);
    });
    return Array.from(map.values()).filter((c) => c.isActive !== false);
  }, [client, caseClients]);

  const [links, setLinks] = useState<IntakeLink[] | null>(null);
  const displayNow = useIntakeLinkDisplayClock(links);
  const [listError, setListError] = useState("");
  const [formOpen, setFormOpen] = useState(false);

  // Form alanları
  const [clientId, setClientId] = useState("");
  const [scope, setScope] = useState<Set<IntakeFieldCategory>>(new Set());
  const [expiresAt, setExpiresAt] = useState("");
  const [maxUses, setMaxUses] = useState("");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState("");

  // Üretim sonrası TEK seferlik URL gösterimi
  const [created, setCreated] = useState<{ caseId: string; url: string; emailDispatchStatus: CreateIntakeLinkResult['emailDispatchStatus'] } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState("");
  const [revokeStale, setRevokeStale] = useState("");
  const rowLock = useKeyedSubmitLock();

  const loadLinks = useCallback(async (opts?: { propagateError?: boolean }) => {
    setListError("");
    try {
      const data = await api.listIntakeLinks(caseId);
      setLinks(data);
    } catch (e) {
      // PR-2A1 DEPENDENCY_FIXED: bos liste GERCEK durum sanilmasin; hata gorunur ve
      // mutation refresh'i olarak cagrildiginda propagate edilir.
      setLinks([]);
      setListError("Linkler yüklenemedi.");
      if (opts?.propagateError) throw e;
    }
  }, [caseId]);

  useEffect(() => {
    loadLinks();
  }, [loadLinks]);

  // Form açılınca varsayılan müvekkil = ilk aktif müvekkil
  useEffect(() => {
    if (formOpen && !clientId && clientOptions.length > 0) {
      setClientId(clientOptions[0].id);
    }
  }, [formOpen, clientId, clientOptions]);

  const toggleCategory = (cat: IntakeFieldCategory) => {
    setScope((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  const resetForm = () => {
    setScope(new Set());
    setExpiresAt("");
    setMaxUses("");
    setFormError("");
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError("");
    if (!clientId) {
      setFormError("Lütfen bir müvekkil seçin.");
      return;
    }
    if (scope.size === 0) {
      setFormError("Lütfen en az bir kategori seçin.");
      return;
    }
    const parsedMax = maxUses.trim() ? parseInt(maxUses, 10) : undefined;
    if (parsedMax !== undefined && (!Number.isInteger(parsedMax) || parsedMax < 1)) {
      setFormError("Maksimum kullanım 1 veya daha büyük olmalı.");
      return;
    }
    setCreating(true);
    setCreated(null);
    try {
      const res = await api.createIntakeLink(caseId, {
        clientId,
        scope: Array.from(scope),
        expiresAt: expiresAt ? endOfDayIso(expiresAt) : undefined,
        maxUses: parsedMax,
      });
      setCreated({ caseId, url: res.intakeUrl, emailDispatchStatus: res.emailDispatchStatus });
      setCopied(false);
      setFormOpen(false);
      resetForm();
      await loadLinks();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Link üretilemedi.";
      setFormError(msg);
      // K-EK-16: kesin rette sunucu bağlantıyı oluşturup iptal etmiştir; liste bir kez okunur ki iptal satırı görünsün.
      const reasonCode = (err as { body?: { reasonCode?: unknown } } | null)?.body?.reasonCode;
      if (reasonCode === "CLIENT_INTAKE_LINK_EMAIL_REJECTED") await loadLinks();
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setRevokeError("");
    setRevokeStale("");
    // PR-2A1: `revokingId` React state'i ayni-tick cift tiki KESMEZ; gercek kilit
    // senkron keyed lock'tur. Ayrica eski akis iptal BASARILI + liste yenileme
    // BASARISIZ durumunu "Link iptal edilemedi" diye TERS raporluyordu.
    await rowLock.run(`intake-link:revoke:${id}`, async () => {
      setRevokingId(id);
      try {
        const outcome = await runMutation({
          mutate: () => api.revokeIntakeLink(id),
          refresh: () => loadLinks({ propagateError: true }),
          failureMessage: "Link iptal edilemedi. Link AKTİF kaldı, lütfen tekrar deneyin.",
          staleMessage: "Link İPTAL EDİLDİ, ancak liste yenilenemedi.",
        });
        if (!rowLock.isMounted()) return;
        if (outcome.status === "FAILED") {
          setRevokeError(outcome.error.message);
          return;
        }
        if (outcome.status === "SUCCESS_STALE") setRevokeStale(outcome.stale);
      } finally {
        if (rowLock.isMounted()) setRevokingId(null);
      }
    });
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
      <div className="flex items-center justify-between mb-1">
        <h3 className="text-base font-semibold text-slate-800">Müvekkil Bilgi Formu Linki</h3>
        <button
          type="button"
          onClick={() => {
            setFormOpen((v) => !v);
            setFormError("");
          }}
          className="text-sm font-medium text-slate-700 hover:text-slate-900"
        >
          {formOpen ? "Kapat" : "+ Yeni bilgi formu linki"}
        </button>
      </div>
      <p className="text-xs text-slate-500 mb-4">
        Güvenli link ile dış bilgi formu doldurulur. Linkin oluşturulması ve e-posta
        gönderim sonucu ayrı gösterilir.
      </p>

      {/* Üretim sonrası TEK seferlik URL kutusu */}
      {created && created.caseId === caseId && (
        <div className="mb-4 rounded-lg border border-green-200 bg-green-50 p-3">
          <p className="text-sm font-medium text-green-800 mb-1">Link üretildi</p>
          <p className="text-xs text-green-700 mb-2">
            Bu link yalnız şimdi gösterilir. Kopyalayıp saklayın.
          </p>
          <p role="status" className="text-xs text-slate-700 mb-2">{intakeLinkEmailMessage(created.emailDispatchStatus)}</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 truncate rounded bg-white border border-green-200 px-2 py-1 text-xs text-slate-700">
              {created.url}
            </code>
            <button
              type="button"
              onClick={handleCopy}
              className="shrink-0 rounded-md bg-green-700 text-white px-3 py-1 text-xs font-medium hover:bg-green-800"
            >
              {copied ? "Kopyalandı" : "Kopyala"}
            </button>
          </div>
        </div>
      )}

      {/* Üretim formu */}
      {formOpen && (
        <form onSubmit={handleCreate} className="mb-4 rounded-lg border border-slate-200 p-4 space-y-3">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Müvekkil</label>
            {clientOptions.length === 0 ? (
              <p className="text-sm text-red-600">Bu dosyada aktif müvekkil yok; link üretilemez.</p>
            ) : (
              <select
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              >
                {clientOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {clientLabel(c)}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">
              İstenen bilgi kategorileri (en az bir)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {ALL_CATEGORIES.map((cat) => (
                <label key={cat} className="flex items-center gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={scope.has(cat)}
                    onChange={() => toggleCategory(cat)}
                    className="rounded border-slate-300"
                  />
                  {CATEGORY_LABELS[cat]}
                </label>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Son kullanma (opsiyonel)</label>
              <input
                type="date"
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Maks. kullanım (varsayılan 1)</label>
              <input
                type="number"
                min={1}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                placeholder="1"
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>

          {formError && <p className="text-sm text-red-600">{formError}</p>}

          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={creating || clientOptions.length === 0}
              className="rounded-md bg-slate-800 text-white px-4 py-2 text-sm font-medium hover:bg-slate-900 disabled:opacity-60"
            >
              {creating ? "Üretiliyor…" : "Oluştur"}
            </button>
            <button
              type="button"
              onClick={() => {
                setFormOpen(false);
                resetForm();
              }}
              className="rounded-md border border-slate-300 px-4 py-2 text-sm text-slate-600 hover:bg-slate-50"
            >
              Vazgeç
            </button>
          </div>
        </form>
      )}

      {/* Mevcut linkler */}
      <div>
        <p className="text-xs text-slate-500 mb-2">
          Mevcut linkler güvenlik nedeniyle tekrar görüntülenemez. Gerekirse yeni link üretip eskisini iptal edin.
        </p>
        {listError && <p className="text-sm text-red-600 mb-2">{listError}</p>}
        {revokeStale ? (
          <div role="status" data-testid="stale-notice" className="mt-1 flex items-start gap-2 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800"><span className="flex-1">{revokeStale}</span><button type="button" onClick={() => void loadLinks()} data-testid="stale-refresh" className="shrink-0 rounded border border-amber-300 px-1 font-medium hover:bg-amber-100">Listeyi yenile</button></div>
        ) : null}
        {revokeError && <p className="text-sm text-red-600 mb-2">{revokeError}</p>}
        {links === null ? (
          <p className="text-sm text-slate-400">Yükleniyor…</p>
        ) : links.length === 0 ? (
          <p className="text-sm text-slate-400">Henüz link üretilmedi.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
                  <th className="py-2 pr-3 font-medium">Durum</th>
                  <th className="py-2 pr-3 font-medium">Kategoriler</th>
                  <th className="py-2 pr-3 font-medium">Oluşturma</th>
                  <th className="py-2 pr-3 font-medium">Son kullanma</th>
                  <th className="py-2 pr-3 font-medium">Kullanım</th>
                  <th className="py-2 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                {links.map((l) => {
                  const displayStatus = intakeLinkDisplayStatus(l, displayNow);
                  return (
                  <tr key={l.id} className="border-b border-slate-100">
                    <td className="py-2 pr-3">
                      <span className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${STATUS_CLASSES[displayStatus]}`}>
                        {STATUS_LABELS[displayStatus]}
                      </span>
                    </td>
                    <td className="py-2 pr-3 text-slate-600">{l.scope.length} kategori</td>
                    <td className="py-2 pr-3 text-slate-600">{fmtDate(l.createdAt)}</td>
                    <td className="py-2 pr-3 text-slate-600">{fmtDate(l.expiresAt)}</td>
                    <td className="py-2 pr-3 text-slate-600">
                      {l.useCount}/{l.maxUses}
                    </td>
                    <td className="py-2 text-right">
                      {l.status === "ACTIVE" && (
                        <button
                          type="button"
                          onClick={() => handleRevoke(l.id)}
                          disabled={revokingId === l.id}
                          className="text-xs font-medium text-red-600 hover:text-red-800 disabled:opacity-60"
                        >
                          {revokingId === l.id ? "İptal ediliyor…" : "İptal"}
                        </button>
                      )}
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
