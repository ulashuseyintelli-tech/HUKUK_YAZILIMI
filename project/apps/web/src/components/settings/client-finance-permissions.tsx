"use client";

// Owner kararı 27.12.2026, soru 17 (B): kişi kartında "Müvekkil Mali Bilgileri" bölümü. İzin kişi ve müvekkil bazındadır; listede
// olmayan müvekkilin mali bilgisi yönetici dahil herkese kapalıdır. Yetkiyi, müvekkilin bu büroda olduğunu ve denetim kaydını sunucu
// sağlar (POST /office/view-all-permissions ve /revoke). Toplu izin YOKTUR.
// Kullanıldığı yer: work-scope-permission-card.tsx.

import { useState } from "react";
import { api, type ClientFinanceKey, type WorkScopePermissionState } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

type Row = WorkScopePermissionState["clientFinance"][number];
type Found = { id: string; label: string };

const EFFECT_LABEL: Record<Row["effect"], string> = { ALLOW: "Mali bilgileri görür", DENY: "Açık ret (görmez)" };
const financeKey = (clientId: string): ClientFinanceKey => `office.client_finance.view:${clientId}`;
const nameOf = (client: { displayName?: string | null; name?: string | null }) => client.displayName || client.name || "Adsız müvekkil";
/** Seçilen gün dahil: bitiş, o günün sonudur (yerel saat). */
const endOfDay = (day: string) => new Date(`${day}T23:59:59.999`).toISOString();
const INPUT = "text-xs border rounded px-2 py-1 bg-white disabled:opacity-50";

export function ClientFinancePermissions({
  personType,
  personId,
  rows,
  disabled,
  onChanged,
}: {
  personType: "lawyer" | "staff";
  personId: string;
  rows: Row[];
  disabled: boolean;
  onChanged: () => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [found, setFound] = useState<Found[] | null>(null);
  const [clientId, setClientId] = useState("");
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

  const find = () => run(async () => {
    setClientId("");
    setFound(null);
    const response = await api.getClients(search.trim());
    if (!Array.isArray(response?.data)) throw new Error("Müvekkil listesi okunamadı.");
    setFound(response.data.map((client: { id: string; displayName?: string; name?: string }) => ({ id: client.id, label: nameOf(client) })));
  }, "Müvekkil aranamadı.");

  const save = () => run(async () => {
    await api.setWorkScopePermission({
      personType, personId, key: financeKey(clientId), effect,
      ...(until ? { validUntil: endOfDay(until) } : {}), ...(reason.trim() ? { reason: reason.trim() } : {}),
    });
    setSearch(""); setFound(null); setClientId(""); setEffect("ALLOW"); setUntil(""); setReason("");
    await onChanged();
  }, "İzin kaydedilemedi.");

  const revoke = (row: Row) => run(async () => {
    await api.revokeWorkScopePermission({ personType, personId, key: financeKey(row.clientId) });
    await onChanged();
  }, "İzin geri alınamadı.");

  return (
    <section className="mt-3 border-t pt-2" aria-label="Müvekkil Mali Bilgileri" data-testid="client-finance-permissions">
      <div className="text-xs font-medium">Müvekkil Mali Bilgileri</div>
      <p className="text-[10px] text-muted-foreground">
        Avans, masraf, dağıtım, ödeme, ücret ve ekstreyi görme ve bunlara onay verme izni; her müvekkil için ayrı verilir. Listede olmayan
        müvekkilin mali bilgisi bu kişiye kapalıdır. Ortak dosyada bütün müvekkillerin izni gerekir. Dosya görünümünü genişletmez.
      </p>
      {error && <p className="mt-1 text-xs text-red-600" role="alert">{error}</p>}
      {rows.length === 0 ? (
        <p className="mt-1 text-[11px] text-amber-700">Hiçbir müvekkil için izin verilmemiş; bu kişi müvekkillerin mali bilgilerini göremez.</p>
      ) : (
        <ul className="mt-1 divide-y rounded border bg-white">
          {rows.map((row) => (
            <li key={row.clientId} className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
              <span>
                {row.clientName}
                <span className={`ml-2 text-[10px] ${row.effect === "DENY" ? "text-red-700" : "text-green-700"}`}>{EFFECT_LABEL[row.effect]}</span>
                {row.validUntil && <span className="ml-2 text-[10px] text-muted-foreground">Bitiş: {new Date(row.validUntil).toLocaleDateString("tr-TR")}</span>}
              </span>
              <button type="button" className="text-[11px] underline disabled:opacity-50" disabled={off} onClick={() => void revoke(row)} aria-label={`${row.clientName} iznini geri al`}>
                Geri al
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          className={INPUT} aria-label="Müvekkil ara" placeholder="Müvekkil adı" value={search} disabled={off}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (search.trim()) void find(); } }}
        />
        <button type="button" className={INPUT} disabled={off || !search.trim()} onClick={() => void find()}>Ara</button>
        {found?.length === 0 && <span className="text-[11px] text-muted-foreground">Bu adla müvekkil bulunamadı.</span>}
      </div>
      {!!found?.length && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <select className={INPUT} aria-label="Müvekkil" value={clientId} disabled={off} onChange={(e) => setClientId(e.target.value)}>
            <option value="">Müvekkil seçin</option>
            {found.map((client) => <option key={client.id} value={client.id}>{client.label}</option>)}
          </select>
          <select className={INPUT} aria-label="İzin" value={effect} disabled={off} onChange={(e) => setEffect(e.target.value as Row["effect"])}>
            <option value="ALLOW">{EFFECT_LABEL.ALLOW}</option>
            <option value="DENY">{EFFECT_LABEL.DENY}</option>
          </select>
          <label className="text-[11px]">Bitiş (isteğe bağlı) <input type="date" className={INPUT} value={until} disabled={off} onChange={(e) => setUntil(e.target.value)} /></label>
          <input className={INPUT} aria-label="Neden" placeholder="Neden (isteğe bağlı)" value={reason} disabled={off} onChange={(e) => setReason(e.target.value)} />
          <button type="button" className={INPUT} disabled={off || !clientId} onClick={() => void save()}>İzni kaydet</button>
        </div>
      )}
    </section>
  );
}
