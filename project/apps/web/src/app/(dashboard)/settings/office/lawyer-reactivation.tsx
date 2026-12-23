"use client";

import { useState } from "react";
import { listInactiveLawyers, reactivateLawyer, type InactiveLawyer } from "@/lib/office-lifecycle-api";
import { useSubmitLock } from "@/lib/use-submit-lock";
import { runMutation } from "@/lib/mutation-outcome";
import { HistoryButtons, passiveLabel, type OpenHistory } from "./passive-history";

export function LawyerReactivation({ refresh, onStale, onHistory, departure = false }: {
  refresh: () => Promise<void>;
  onStale: (message: string) => void;
  /** Yoksa geçmiş girişleri çizilmez (yetki doğrulanmadı ya da düştü). */
  onHistory?: OpenHistory;
  /** Sunucu avukat kartının ayrılış ve devir kaydını okuma yetkisini bildirdi mi? */
  departure?: boolean;
}) {
  const lock = useSubmitLock();
  const [busy, setBusy] = useState(false);
  const [cards, setCards] = useState<InactiveLawyer[] | null>(null);
  const [selected, setSelected] = useState<InactiveLawyer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = () => lock.run(async () => {
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      const rows = await listInactiveLawyers();
      if (lock.isMounted()) setCards(rows);
    } catch (e) {
      if (!lock.isMounted()) return;
      setError((e as { status?: number })?.status === 403 ? "Pasif avukatları görme yetkiniz yok." : "Pasif avukatlar yüklenemedi.");
    } finally {
      if (lock.isMounted()) setBusy(false);
    }
  });

  const submit = (card: InactiveLawyer) => lock.run(async () => {
    setBusy(true);
    setError(null);
    let status: number | undefined;
    const result = await runMutation({
      mutate: () => reactivateLawyer(card.id),
      refresh,
      onObserve: (phase, e) => { if (phase === "MUTATION") status = (e as { status?: number })?.status; },
      failureMessage: "Avukat kartı etkinleştirilemedi.",
      staleMessage: "Avukat kartı etkinleştirildi ancak liste yenilenemedi.",
    });
    if (result.status === "SUCCESS_STALE") onStale(result.stale);
    if (!lock.isMounted()) return;
    setBusy(false);
    setSelected(null);
    setCards(null);
    if (result.status === "FAILED") {
      setError(status === 403 ? "Bu kartı etkinleştirme yetkiniz yok." : result.error.message);
      return;
    }
    setSaved(result.status === "SUCCESS");
  });

  return (
    <section aria-label="Pasif avukatlar" className="mx-5 mt-3 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm">
      <button type="button" className="font-medium text-indigo-700 disabled:opacity-50" disabled={busy}
        onClick={() => {
          if (!cards) return void load();
          setCards(null);
          setSelected(null);
        }}>
        {cards ? "Pasif avukatları gizle" : "Pasif avukatları göster"}
      </button>
      {busy && <p role="status">{selected ? "Kart etkinleştiriliyor…" : "Kartlar yükleniyor…"}</p>}
      {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
      {saved && <p role="status" className="mt-2 text-emerald-800">Avukat kartı etkinleştirildi. Giriş hesabı açılmadı.</p>}
      {cards?.length === 0 && <p className="mt-2">Pasif avukat yok.</p>}
      {cards?.map(card => {
        const fullName = `${card.name} ${card.surname}`;
        return (
          <div key={card.id} className="mt-2 border-t border-stone-200 pt-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-medium">{fullName}</p>
                <p className="text-xs text-stone-600">{card.barCity || "Baro ili belirtilmemiş"} · {card.barNumber || "Sicil numarası belirtilmemiş"}</p>
                {onHistory && <HistoryButtons departure={departure} onOpen={onHistory} card={{
                  cardType: "LAWYER", cardId: card.id, label: passiveLabel(fullName, card.id, cards.map(other => `${other.name} ${other.surname}`)),
                }} />}
              </div>
              {selected?.id !== card.id && (
                <button type="button" disabled={busy} aria-label={`${fullName} kartını incele`} className="text-indigo-700" onClick={() => setSelected(card)}>İncele</button>
              )}
            </div>
            {selected?.id === card.id && (
              <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-3">
                <p>Kimliği doğruladıktan sonra kartı en düşük yetkiyle etkinleştirin. Eski ayrıcalıklar geri verilmez. Giriş hesabı açılmaz.</p>
                <div className="mt-2 flex gap-3">
                  <button type="button" disabled={busy} className="rounded bg-indigo-700 px-3 py-1.5 text-white disabled:opacity-50" onClick={() => void submit(card)}>Kartı etkinleştir</button>
                  <button type="button" disabled={busy} onClick={() => setSelected(null)}>Vazgeç</button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}