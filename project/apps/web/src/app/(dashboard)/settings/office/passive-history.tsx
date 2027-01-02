"use client";

import { useEffect, useState } from "react";
import { z } from "zod/v3";
import { api } from "@/lib/api";
import type { DepartureCard } from "@/lib/office-lifecycle-api";
import { useSubmitLock } from "@/lib/use-submit-lock";
import { TransferReceipt } from "./departure-work";

/**
 * FINAL-R01 D03-e: ayrılmış kişinin izin ve devir geçmişi pasif listeden salt okunur açılır. Buradaki istekler yalnız okur.
 * Yetki denetimi sunucudadır; sayfa bu girişleri yalnız büro yetkisi doğrulanmışken çizer. Ayrılış ve devir kaydı daha dar
 * yetki ister: girişi yalnız sunucunun o kart türü için okunabilir bildirdiği kullanıcıda çizilir (`departure`).
 */
export type HistoryView = "absence" | "departure";
export type OpenHistory = (view: HistoryView, card: DepartureCard) => void;

const id = z.string().trim().min(1);
const count = z.number().int().nonnegative();
// Kart listesinden yalnız ekranda gösterilen alanlar tutulur. Eksik yanıt boş liste sayılmaz.
const staffRows = z.object({ data: z.array(z.object({ id, firstName: id, lastName: z.string(), staffType: id, isActive: z.boolean() })) });
const history = z.object({
  restricted: z.boolean(),
  transfers: z.array(z.object({ at: z.string().datetime(), transferred: count, unassigned: count, addedToCase: count })),
});
const denied = (cause: unknown) => [401, 403].includes((cause as { status?: number })?.status ?? 0);

/** Kullanıldığı yerler: pasif avukat ve pasif personel listeleri. Aynı adlı kartlar kart numarasıyla ayrılır. */
export function passiveLabel(name: string, cardId: string, names: string[]) {
  const key = (value: string) => value.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
  return names.filter(other => key(other) === key(name)).length > 1 ? name + " · Kart " + cardId : name;
}

export function HistoryButtons({ card, departure, onOpen }: { card: DepartureCard; departure: boolean; onOpen: OpenHistory }) {
  return (
    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium text-indigo-700">
      <button type="button" className="hover:underline" aria-label={card.label + " izin geçmişi"} onClick={() => onOpen("absence", card)}>İzin geçmişi</button>
      {departure && <button type="button" className="hover:underline" aria-label={card.label + " ayrılış ve devir kaydı"} onClick={() => onOpen("departure", card)}>Ayrılış ve devir kaydı</button>}
    </div>
  );
}

export function PassiveStaff({ typeLabel, departure, onHistory }: { typeLabel: (type: string) => string; departure: boolean; onHistory: OpenHistory }) {
  const { run, isMounted } = useSubmitLock();
  const [busy, setBusy] = useState(false);
  const [cards, setCards] = useState<z.infer<typeof staffRows>["data"] | null>(null);
  const [error, setError] = useState("");
  const load = () => run(async () => {
    setBusy(true);
    setError("");
    try {
      const { data } = await api.get<unknown>("/staff?includeInactive=true");
      const rows = staffRows.parse(data).data.filter(row => !row.isActive);
      if (isMounted()) setCards(rows);
    } catch (cause) {
      if (isMounted()) setError(denied(cause) ? "Pasif personeli görme yetkiniz yok." : "Pasif personel yüklenemedi. Yeniden deneyin.");
    } finally {
      if (isMounted()) setBusy(false);
    }
  });
  const names = cards?.map(card => [card.firstName, card.lastName].join(" ").trim()) ?? [];
  return (
    <section aria-label="Pasif personel" className="mx-5 mt-3 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm">
      <button type="button" className="font-medium text-indigo-700 disabled:opacity-50" disabled={busy}
        onClick={() => { if (cards) setCards(null); else void load(); }}>
        {cards ? "Pasif personeli gizle" : "Pasif personeli göster"}
      </button>
      {busy && <p role="status">Kartlar yükleniyor…</p>}
      {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
      {cards?.length === 0 && <p className="mt-2">Pasif personel yok.</p>}
      {cards?.map((card, index) => (
        <div key={card.id} className="mt-2 border-t border-stone-200 pt-2">
          <p className="font-medium">{names[index]}</p>
          <p className="text-xs text-stone-600">{typeLabel(card.staffType)}</p>
          <HistoryButtons departure={departure} card={{ cardType: "STAFF", cardId: card.id, label: passiveLabel(names[index], card.id, names) }} onOpen={onHistory} />
        </div>
      ))}
    </section>
  );
}

/** Kullanıldığı yer: salt okunur ayrılış penceresi. Pencere yenilenince yeniden kurulur ve baştan okur. */
export function TransferHistory({ cardType, cardId }: Pick<DepartureCard, "cardType" | "cardId">) {
  const [data, setData] = useState<z.infer<typeof history> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api.get<unknown>("/office-lifecycle/people/" + cardType + "/" + encodeURIComponent(cardId) + "/transfer-history")
      .then(result => { const parsed = history.parse(result.data); if (current) setData(parsed); })
      .catch(cause => {
        if (current) setError(denied(cause) ? "Devir geçmişini görüntüleme yetkiniz yok." : "Devir geçmişi yüklenemedi. Yeniden deneyin.");
      });
    return () => { current = false; };
  }, [cardType, cardId]);
  return (
    <section aria-label="Devir geçmişi" className="space-y-1 rounded-xl border border-stone-200 bg-white p-4">
      <h3 className="font-semibold">Devir geçmişi</h3>
      {error && <p role="alert" className="text-red-900">{error}</p>}
      {!data && !error && <p role="status">Devir geçmişi yükleniyor…</p>}
      {data?.restricted && <p className="text-amber-900">Devir geçmişi kısıtlı. Yalnızca erişebildiğiniz kayıtlar gösterilir.</p>}
      {data && !data.restricted && data.transfers.length === 0 && <p>Bu kart için ayrılış devri kaydı yok.</p>}
      {data?.transfers.map((row, index) => <TransferReceipt key={index} row={row} />)}
    </section>
  );
}
