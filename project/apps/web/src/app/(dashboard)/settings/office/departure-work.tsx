"use client";

import { useState } from "react";
import { AlertTriangle, ExternalLink } from "lucide-react";
import type { DepartureCard, DepartureItem, TransferItem, TransferPlan } from "@/lib/office-lifecycle-api";
import { TURKEY_CALENDAR_TIME_ZONE } from "@/lib/turkey-calendar";

const labels = {
  TASK: "Görev", REJECTED_UNASSIGNED: "Reddedilmiş, atanmamış görev", AUTO_SYSTEM: "Sistemin kapattığı görev",
  OPERATION: "Dosya sorumluluğu", LEGAL: "Hukuki sorumlu avukat", CASE_STAFF: "Dosya ekibi üyeliği",
  APPROVAL: "Bekleyen onay talebi", INVITE: "Açık giriş daveti", OFFICE_RECIPIENT: "Bildirim alıcısı",
  ADDRESS: "Adres görevi", ICRABOT: "İcraBot görevi", UYAP_APPROVAL: "UYAP onayı", UYAP_SIGNATURE: "UYAP imzası",
};
const stages = { OPEN: "Açık", AWAITING: "Kontrol bekliyor", REVISION_REQUESTED: "Düzeltme istendi", REJECTED: "Reddedildi" };
const channels = {
  ESCALATION_MANAGER: "Yönetici", ESCALATION_FOUNDER: "Kurucu", TEAM_LEAD: "Ekip lideri",
  POA_EXPIRY: "Vekâlet süresi", OP_STAFF_TYPE: "Personel türü",
};
const trTimestamp = new Intl.DateTimeFormat("tr-TR", {
  timeZone: TURKEY_CALENDAR_TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
});
const cardKey = (card: DepartureCard) => card.cardType + ":" + card.cardId;
const itemKey = (item: DepartureItem) => [item.kind, item.id, item.channel].join(":");
const action = "rounded-lg bg-stone-900 px-4 py-2 font-medium text-white disabled:opacity-45";
const link = "inline-flex items-center gap-1 text-indigo-700 underline underline-offset-2";

function WorkLabel({ item }: { item: DepartureItem }) {
  return (
    <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
      <p className="font-medium text-stone-900">
        {labels[item.kind]}{item.stage && " · " + stages[item.stage]}
        {item.channel && " · " + channels[item.channel]}{item.scheduled && " · İleri tarihli"}
      </p>
      {item.kind !== "OFFICE_RECIPIENT" && item.kind !== "OPERATION" && (
        <p className="text-xs text-stone-600">Kayıt {item.id}</p>
      )}
      {item.caseId && <a className={link + " text-xs"} href={"/cases/" + encodeURIComponent(item.caseId)}
        target="_blank" rel="noopener noreferrer">Dosya {item.caseId}<ExternalLink size={12} aria-hidden /></a>}
      {item.referenceOnly && <p className="text-xs text-stone-600">Bu kaydı ilgili işlem ekranında inceleyin.</p>}
      {item.lastRecipient && <p className="font-medium text-amber-900">Bu kişi son alıcı. Bildirimler için yeni bir alıcı belirleyin.</p>}
      {item.noEligibleReviewer && <p className="font-medium text-amber-900">Uygun kontrolcü yok. Görevin kontrol yetkilerini gözden geçirin.</p>}
    </div>
  );
}

/** Kullanıldığı yerler: izin dönemindeki önceki devirler ve pasif kartın devir geçmişi. */
export function TransferReceipt({ row }: { row: { at: string; transferred: number; unassigned: number; addedToCase: number } }) {
  return (
    <p>
      {trTimestamp.format(new Date(row.at))} · {row.transferred - row.unassigned} iş devredildi, {row.unassigned} görev atamasız bırakıldı
      {row.addedToCase > 0 && " · Avukat " + row.addedToCase + " dosyaya eklendi"}
    </p>
  );
}

export function DepartureNotes({ items, person }: { items: DepartureItem[]; person: DepartureCard }) {
  const has = (kind: DepartureItem["kind"]) => items.some(item => item.kind === kind);
  const sections = [
    { title: "Ayrı ekranda işlem", rows: items.filter(item => item.resolution === "SEPARATE") },
    { title: "Yalnızca bilgi", rows: items.filter(item => item.resolution === "INFO") },
  ];
  return (
    <>
      {sections.map(({ title, rows }) => rows.length > 0 && (
        <section className="rounded-xl border border-stone-200 bg-white" key={title}>
          <h3 className="px-4 py-3 font-semibold">{title} · {rows.length}</h3>
          <ul className="divide-y divide-stone-100 border-t border-stone-100">
            {rows.map(row => <li className="px-4 py-3" key={itemKey(row)}><WorkLabel item={row} /></li>)}
          </ul>
        </section>
      ))}
      {items.length > 0 && (
        <div className="space-y-1.5 text-sm text-stone-700">
          {has("APPROVAL") && <p>Onaylar devredilmez. Talebi yalnız talep sahibi geri çekebilir. İncelemek için{" "}
            <a href="/office-approvals" className={link} target="_blank" rel="noopener noreferrer">Onay Kutusu</a> ekranını açın. Gerekirse kaynak işlem ekranından yeniden talep oluşturun.</p>}
          {(has("UYAP_APPROVAL") || has("UYAP_SIGNATURE")) && <p>UYAP onayları ve imzaları devredilmez. İlgili dosyada kontrol edin.</p>}
          {items.some(row => row.channel === "POA_EXPIRY") && (
            <p>Vekâlet süresi alıcılarını büro yöneticisiyle ayrıca kontrol edin. Bu adım alıcı ayarlarını değiştirmez.</p>
          )}
          {items.some(row => row.kind === "OFFICE_RECIPIENT" && row.channel !== "POA_EXPIRY" && row.channel !== "OP_STAFF_TYPE") && (
            <p>Bildirim alıcılarını yetkili büro yöneticisiyle kontrol edin.</p>
          )}
          {items.some(row => row.channel === "OP_STAFF_TYPE") && <p>Alıcıları{" "}
            <a href="/settings/office?section=escalation" className={link} target="_blank" rel="noopener noreferrer">büro bildirim ayarlarında</a> inceleyin.</p>}
          {has("INVITE") && <p>Daveti iptal etmek için{" "}
            <a href={"/settings/office?section=" + (person.cardType === "LAWYER" ? "lawyers" : "staff")}
              className={link} target="_blank" rel="noopener noreferrer">kişi kartını</a> düzenleyip Giriş Erişimi bölümünü açın.</p>}
          {has("CASE_STAFF") && <p>Personelin dosya üyeliği otomatik kaldırılmaz. Ekibi ilgili dosyada inceleyin.</p>}
        </div>
      )}
    </>
  );
}

type Selection = { value: string; add: boolean };
type Props = {
  items: TransferItem[];
  person: DepartureCard;
  candidates: readonly DepartureCard[];
  candidateWarning?: string;
  canAdd: boolean;
  busy: boolean;
  onEdit: () => void;
  onTransfer: (plan: TransferPlan, expected: number) => void;
};

export function DepartureTransfer({ items, person, candidates, candidateWarning, canAdd, busy, onEdit, onTransfer }: Props) {
  const [byItem, setByItem] = useState(false);
  const [choices, setChoices] = useState<Record<string, Selection>>({});
  const [review, setReview] = useState(false);
  const options = candidates.filter(card => cardKey(card) !== cardKey(person));
  const chooseMode = (value: boolean) => {
    setByItem(value);
    setChoices({});
    onEdit();
  };
  function group(rows: TransferItem[], key: string, title: string) {
    const eligible = rows.some(row => row.kind === "LEGAL") ? options.filter(card => card.cardType === "LAWYER") : options;
    const allowEmpty = rows.every(row => row.kind === "TASK");
    const choice = choices[key];
    const recipient = eligible.find(card => cardKey(card) === choice?.value);
    const unassigned = allowEmpty && choice?.value === "unassigned";
    const offerAdd = canAdd && recipient?.cardType === "LAWYER" && rows.some(row => row.caseId);
    const add = offerAdd && choice?.add;
    const value = recipient || unassigned ? choice.value : "";
    const change = (next: Selection) => {
      onEdit();
      setChoices(prev => ({ ...prev, [key]: next }));
    };
    const selection = recipient ? {
      target: { cardType: recipient.cardType, cardId: recipient.cardId }, ...(add ? { addToCase: true as const } : {}),
    } : unassigned ? { target: null } : undefined;
    const field = (
      <div className="min-w-0 space-y-2">
        <label className="block">
          <span className={byItem ? "sr-only" : "mb-1 block text-xs font-semibold text-stone-700"}>{title}</span>
          <select value={value} onChange={event => change({ value: event.target.value, add: false })}
            className="w-full min-w-0 rounded-lg border border-stone-300 bg-white px-2 py-2 text-sm focus:border-indigo-600 focus:ring-indigo-600">
            <option value="">{byItem ? "Şimdilik seçme" : "Devralan seçin"}</option>
            {eligible.map(card => <option key={cardKey(card)} value={cardKey(card)}>
              {card.label} · {card.cardType === "LAWYER" ? "Avukat" : "Personel"}
            </option>)}
            {allowEmpty && <option value="unassigned">Atamasız bırak</option>}
          </select>
        </label>
        {!candidateWarning && !eligible.length && <p className="text-xs text-amber-900">Listede uygun devralan yok.</p>}
        {offerAdd && <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={!!add} className="mt-1 accent-indigo-700"
            onChange={event => change({ value, add: event.target.checked })} />
          <span>Üyeliği yoksa dosyaya ekle{byItem ? " · " + rows[0].caseId : " (seçili tüm dosyalarda)"}</span>
        </label>}
        {add && <p className="text-xs text-amber-900">Dosyaya eklemek vekâlet veya imza yetkisi vermez.</p>}
      </div>
    );
    const summary = recipient
      ? recipient.label + (recipient.cardType === "LAWYER" ? " · Avukat" : " · Personel") + (add ? " · Üyeliği yoksa dosyaya ekle" : "")
      : "Atamasız bırak";
    return { selection, field, unassigned, summary };
  }

  const single = group(items, "all", "Devralan");
  const rows = byItem ? items.map(item => ({
    item, ...group([item], itemKey(item), "Devralan · " + labels[item.kind] + " " + item.id),
  })) : [];
  const chosen = rows.flatMap(({ item, selection }) => selection ? [{ kind: item.kind, id: item.id, ...selection }] : []);
  const plan = byItem ? { items: chosen } : single.selection;
  const total = byItem ? chosen.length : single.selection ? items.length : 0;
  const unassigned = byItem ? chosen.filter(row => !row.target).length : single.unassigned ? total : 0;
  return (
    <section className="rounded-xl border border-stone-200 bg-white">
      <fieldset disabled={review || busy}>
        <legend className="sr-only">Devir seçimleri</legend>
        <div className="space-y-3 p-4">
          <h3 className="font-semibold">Devredilecek işler · {items.length}</h3>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {["Tek kişiye", "Kalem bazında"].map((title, index) => (
              <label key={title} className="flex items-center gap-2">
                <input type="radio" className="accent-indigo-700" checked={byItem === !!index}
                  onChange={() => chooseMode(!!index)} name="departure-mode" />
                {title}
              </label>
            ))}
          </div>
          {(items.some(item => item.kind === "LEGAL") || (byItem
            ? chosen.some(choice => "addToCase" in choice) : single.selection && "addToCase" in single.selection)) && (
            <p className="text-xs text-amber-900">Vekâletini kontrol edin. Devir yeni vekâlet oluşturmaz.</p>
          )}
          {candidateWarning && <p role="status" className="text-sm text-amber-900">{candidateWarning}</p>}
          {!byItem && single.field}
        </div>
        <ul className="divide-y divide-stone-100 border-y border-stone-100">
          {items.map((item, index) => (
            <li key={itemKey(item)} className="grid min-w-0 items-start gap-2 px-4 py-3 sm:grid-cols-2">
              <WorkLabel item={item} />
              {byItem && rows[index].field}
            </li>
          ))}
        </ul>
      </fieldset>
      <div className="space-y-3 p-4">
        {items.some(item => item.kind === "TASK") && (
          <p className="text-xs text-stone-600">İptal edilecek bir iş varsa{" "}
            <a href="/tasks" target="_blank" rel="noopener noreferrer" className={link}>Görevler ekranında iptal edin</a> ve listeyi yenileyin.</p>
        )}
        {review && <div className="flex gap-2 rounded-lg bg-amber-50 p-3 text-amber-950">
          <AlertTriangle aria-hidden size={17} className="mt-0.5 shrink-0" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <p>{total - unassigned} iş devredilecek, {unassigned} görev atamasız kalacak. Seçimleri kontrol edin.</p>
            <ul aria-label="Devir özeti" className="mt-2 space-y-1 text-xs">
              {byItem ? rows.map(({ item, selection, summary }) => selection && (
                <li key={itemKey(item)}>{labels[item.kind]} {item.id} → {summary}</li>
              )) : <li>{single.summary}</li>}
            </ul>
          </div>
        </div>}
        <div className="flex flex-wrap items-center justify-between gap-2">
          {review ? <button type="button" disabled={busy} onClick={() => setReview(false)}>Seçimi değiştir</button>
            : <span className="text-sm text-stone-600">{total} / {items.length} iş seçildi</span>}
          <button type="button" className={action} disabled={busy || !total} onClick={() => {
            if (!review) return setReview(true);
            if (plan && total) { setReview(false); onTransfer(plan, total); }
          }}>{review ? "Devri onayla" : "Seçimi incele"}</button>
        </div>
      </div>
    </section>
  );
}
