"use client";

// Owner kararı 27.12.2026, soru 17 (B): kişi kartında "Müvekkil Mali Bilgileri" bölümü. İzin kişi ve müvekkil bazındadır; listede
// olmayan müvekkilin mali bilgisi yönetici dahil herkese kapalıdır. Yetkiyi, müvekkilin bu büroda olduğunu ve denetim kaydını sunucu
// sağlar (POST /office/view-all-permissions ve /revoke). Yönetici birden çok müvekkili kendisi işaretleyebilir; her müvekkil için ayrı
// istek, ayrı izin satırı ve ayrı denetim kaydı oluşur. "Bütün / gelecekteki müvekkiller" izni YOKTUR.
// Kullanıldığı yer: work-scope-permission-card.tsx.

import { useState, type KeyboardEvent } from "react";
import { api, type ClientFinanceKey, type WorkScopePermissionState } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

type Row = WorkScopePermissionState["clientFinance"][number];
type Found = { clientId: string; clientName: string; identityMasked?: string | null };

const EFFECT_LABEL: Record<Row["effect"], string> = { ALLOW: "Mali bilgileri görür", DENY: "Açık ret (görmez)" };
const financeKey = (clientId: string): ClientFinanceKey => `office.client_finance.view:${clientId}`;
/** Aynı adlı müvekkiller karışmasın: adın yanına maskeli kimlik no; o da ayırmıyorsa kayıt kodunun sonu. Sunucu maskeli gönderir. */
function clientLabels(clients: Found[]): (clientId: string) => string {
  const byId = new Map(clients.map((client) => [client.clientId, client]));
  const alike = (client: Found, other: Found) =>
    client.clientId !== other.clientId && client.clientName === other.clientName && (!client.identityMasked || client.identityMasked === other.identityMasked);
  return (clientId) => {
    const client = byId.get(clientId);
    if (!client) return "Adsız müvekkil";
    const extra = [
      client.identityMasked ? `kimlik no ${client.identityMasked}` : "",
      [...byId.values()].some((other) => alike(client, other)) ? `kayıt …${clientId.slice(-6)}` : "",
    ].filter(Boolean).join(", ");
    return extra ? `${client.clientName} (${extra})` : client.clientName;
  };
}
/** Seçilen gün dahil: bitiş, o günün sonudur (yerel saat). */
const endOfDay = (day: string) => new Date(`${day}T23:59:59.999`).toISOString();
const INPUT = "text-xs border rounded px-2 py-1 bg-white disabled:opacity-50";

export function ClientFinancePermissions({
  personType,
  personId,
  rows,
  disabled,
  lockedReason = null,
  onChanged,
}: {
  personType: "lawyer" | "staff";
  personId: string;
  rows: Row[];
  disabled: boolean;
  /** Doluysa bakan kişi mali izin veremez: izinler salt okunur gösterilir, nedeni yazılır. Kuralı sunucu uygular. */
  lockedReason?: string | null;
  onChanged: () => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  /** Gösterilen listenin araması ve son sayfası; `more`: sunucuda devamı var. */
  const [shown, setShown] = useState({ query: "", page: 1, more: false });
  const [picked, setPicked] = useState<string[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [effect, setEffect] = useState<Row["effect"]>("ALLOW");
  const [until, setUntil] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const off = disabled || busy;

  const run = async (work: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e: unknown) {
      setError(toActionErrorMessage(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  const rowOf = (clientId: string) => rows.find((row) => row.clientId === clientId);
  const labelOf = clientLabels([...rows, ...(found ?? [])]);
  /** Kaydı olan müvekkil toplu seçime girmez: açık ret ya da süreli izin fark edilmeden değişmesin; tek tek işaretlenebilir. */
  const selectable = (found ?? []).filter((client) => !rowOf(client.clientId));
  const allPicked = selectable.length > 0 && selectable.every((client) => picked.includes(client.clientId));

  const loadPage = async (query: string, page: number, before: Found[]) => {
    const response = await api.getPermissionClients(query, page);
    if (!Array.isArray(response?.items)) throw new Error("Müvekkil listesi okunamadı.");
    const known = new Set(before.map((client) => client.clientId));
    setFound([...before, ...response.items.filter((client) => !known.has(client.clientId))]);
    setShown({ query, page, more: response.hasMore === true });
  };

  const find = () => run(async () => {
    setPicked([]);
    setFound(null);
    await loadPage(search.trim(), 1, []);
  }, "Müvekkil aranamadı.");

  const showMore = () => run(() => loadPage(shown.query, shown.page + 1, found ?? []), "Listenin devamı okunamadı.");

  const save = () => run(async () => {
    const chosen = (found ?? []).filter((client) => picked.includes(client.clientId));
    const options = { ...(until ? { validUntil: endOfDay(until) } : {}), reason: reason.trim() };
    let done = 0;
    try {
      for (const client of chosen) {
        if (chosen.length > 1) setProgress(`Kaydediliyor: ${done + 1} / ${chosen.length}`);
        await api.setWorkScopePermission({ personType, personId, key: financeKey(client.clientId), effect, ...options });
        done += 1;
      }
    } catch (e: unknown) {
      if (chosen.length === 1) throw e;
      // İlk redde durulur; kaydedilenler geçerlidir, kalanlar işaretli kalır.
      setPicked(chosen.slice(done).map((client) => client.clientId));
      if (done > 0) await onChanged();
      setError(`${chosen.length} müvekkilden ${done} tanesinin izni kaydedildi. "${labelOf(chosen[done].clientId)}" kaydedilemedi: ${toActionErrorMessage(e, "İzin kaydedilemedi.")} Kalanlar işaretli duruyor.`);
      return;
    } finally {
      setProgress(null);
    }
    setSearch(""); setFound(null); setPicked([]); setEffect("ALLOW"); setUntil(""); setReason("");
    await onChanged();
  }, "İzin kaydedilemedi.");

  const revoke = (row: Row) => run(async () => {
    await api.revokeWorkScopePermission({ personType, personId, key: financeKey(row.clientId), reason: reason.trim() });
    setReason(""); // önceki gerekçe yeni işleme taşınmaz
    await onChanged();
  }, "İzin geri alınamadı.");

  /** Bölüm kişi kartının formu içindedir: girdideki Enter kartı kaydedip kapatır, işaretlenen izinler kaybolurdu. */
  const keepFormOpen = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
  };

  return (
    <section className="mt-3 border-t pt-2" aria-label="Müvekkil Mali Bilgileri" data-testid="client-finance-permissions" onKeyDown={keepFormOpen}>
      <div className="text-xs font-medium">Müvekkil Mali Bilgileri</div>
      <p className="text-[10px] text-muted-foreground">
        Avans, masraf, dağıtım, ödeme, ücret ve ekstreyi görme ve bunlara onay verme izni; her müvekkil için ayrı verilir. Listede olmayan
        müvekkilin mali bilgisi bu kişiye kapalıdır. Ortak dosyada bütün müvekkillerin izni gerekir. Dosya görünümünü genişletmez.
      </p>
      {lockedReason && <p className="mt-1 text-[11px] text-amber-700" role="note">{lockedReason}</p>}
      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
      {!lockedReason && (
        <label className="mt-1 flex items-center gap-2 text-[11px]">
          Neden (zorunlu)
          <input className={`${INPUT} flex-1`} aria-label="Neden" placeholder="İzni vermek ya da geri almak için yazın" maxLength={1000} value={reason} disabled={off} onChange={(e) => setReason(e.target.value)} />
        </label>
      )}
      {rows.length === 0 ? (
        <p className="mt-1 text-[11px] text-amber-700">Hiçbir müvekkil için izin verilmemiş; bu kişi müvekkillerin mali bilgilerini göremez.</p>
      ) : (
        <ul className="mt-1 divide-y rounded border bg-white">
          {rows.map((row) => (
            <li key={row.clientId} className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
              <span>
                {labelOf(row.clientId)}
                <span className={`ml-2 text-[10px] ${row.effect === "DENY" ? "text-red-700" : "text-green-700"}`}>{EFFECT_LABEL[row.effect]}</span>
                {row.validUntil && <span className="ml-2 text-[10px] text-muted-foreground">Bitiş: {new Date(row.validUntil).toLocaleDateString("tr-TR")}</span>}
              </span>
              {!lockedReason && (
                <button type="button" className="text-[11px] underline disabled:opacity-50" disabled={off || !reason.trim()} onClick={() => void revoke(row)} aria-label={`${labelOf(row.clientId)} iznini geri al`}>
                  Geri al
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!lockedReason && <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className={INPUT} aria-label="Müvekkil ara" placeholder="Müvekkil adı (boş: tümü)" value={search} disabled={off}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void find(); }}
        />
        <button type="button" className={INPUT} disabled={off} onClick={() => void find()}>Ara</button>
        {found?.length === 0 && <span className="text-[11px] text-muted-foreground">Müvekkil bulunamadı.</span>}
      </div>}
      {!lockedReason && !!found?.length && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <fieldset className="w-full rounded border bg-white p-2 text-xs" disabled={off}>
            <legend className="px-1 text-[11px]">Müvekkiller</legend>
            <label className="flex items-center gap-2 border-b pb-1 font-medium">
              <input
                type="checkbox" checked={allPicked} disabled={selectable.length === 0}
                onChange={() => setPicked(allPicked ? [] : selectable.map((client) => client.clientId))}
              />
              Görünen müvekkilleri seç ({selectable.length})
            </label>
            <p className="py-1 text-[10px] text-muted-foreground">
              Yalnız ekrandaki ve bu kişide kaydı olmayan müvekkilleri seçer; listenin devamını ve sonradan eklenen müvekkilleri kapsamaz. Bütün müvekkiller için arama alanını boş bırakın.
            </p>
            <div className="max-h-48 overflow-y-auto">
              {found.map((client) => {
                const row = rowOf(client.clientId);
                const label = labelOf(client.clientId);
                return (
                  <label key={client.clientId} className="flex items-center gap-2 py-0.5">
                    <input
                      type="checkbox" checked={picked.includes(client.clientId)}
                      onChange={(e) => setPicked(e.target.checked ? [...picked, client.clientId] : picked.filter((id) => id !== client.clientId))}
                    />
                    {row ? `${label} (şu an: ${EFFECT_LABEL[row.effect]})` : label}
                  </label>
                );
              })}
            </div>
            {shown.more && (
              <p className="mt-1 flex flex-wrap items-center gap-2 border-t pt-1 text-[11px] text-amber-700">
                <span>Listenin devamı var; ekranda {found.length} müvekkil gösteriliyor.</span>
                <button type="button" className="underline" onClick={() => void showMore()}>Daha fazla göster</button>
              </p>
            )}
          </fieldset>
          <select className={INPUT} aria-label="İzin" value={effect} disabled={off} onChange={(e) => setEffect(e.target.value as Row["effect"])}>
            <option value="ALLOW">{EFFECT_LABEL.ALLOW}</option>
            <option value="DENY">{EFFECT_LABEL.DENY}</option>
          </select>
          <label className="text-[11px]">Bitiş (isteğe bağlı) <input type="date" className={INPUT} value={until} disabled={off} onChange={(e) => setUntil(e.target.value)} /></label>
          <button type="button" className={INPUT} disabled={off || picked.length === 0 || !reason.trim()} onClick={() => void save()}>
            {picked.length > 1 ? `${picked.length} müvekkil için izni kaydet` : "İzni kaydet"}
          </button>
          {progress && <span className="text-[11px]" role="status">{progress}</span>}
        </div>
      )}
    </section>
  );
}
