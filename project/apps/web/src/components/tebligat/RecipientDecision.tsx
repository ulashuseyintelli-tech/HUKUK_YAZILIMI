"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";

/** `GET /tebligat/recipient-options/:caseId` — tereke / kamu kurumu borçlusunda formun soracağı alanlar (soru 26/A). */
export interface RecipientOptions {
  kind: "ESTATE" | "PUBLIC_INSTITUTION" | null;
  canDecide: boolean;
  caseDebtorId: string | null;
  heirs: { id: string; name: string; addressText: string; city?: string | null }[];
}

export interface RecipientDecision {
  kind: "ESTATE" | "PUBLIC_INSTITUTION";
  heirId: string | null;
  recipientName: string;
  reason: string;
  electronicNotPossibleReason: string | null;
}

/** Formun yazdığı karar; adlar oluşturma gövdesiyle aynıdır. */
export interface RecipientChoice {
  recipientHeirId?: string;
  recipientReason?: string;
  electronicNotPossibleReason?: string;
}

export const isElectronicChannel = (channel: string) => channel === "UETS" || channel === "KEP";
const ONLY_LAWYER = "Muhatabı yalnız dosyada görevli avukat belirler. Bu kaydı siz yazamazsınız.";
const field = "mt-1 w-full px-3 py-2 border rounded-lg font-normal";

/** Borçlu değiştikçe yeniden okunur; okunamazsa hata söylenir, kuralı yine sunucu uygular. `undefined`: henüz bilinmiyor. */
export function useRecipientOptions(caseId: string, caseDebtorId: string | undefined, enabled = true) {
  const [state, setState] = useState<{ options?: RecipientOptions; error?: string }>({});
  useEffect(() => {
    let current = true;
    setState({});
    const load = async () => {
      try {
        const res = await api.get(`/tebligat/recipient-options/${caseId}${caseDebtorId ? `?caseDebtorId=${caseDebtorId}` : ""}`);
        if (current) setState({ options: res?.data });
      } catch (err) {
        if (current) setState({ error: toActionErrorMessage(err, "Borçlu türü okunamadı.") });
      }
    };
    if (enabled) void load();
    return () => {
      current = false;
    };
  }, [caseId, caseDebtorId, enabled]);
  return state;
}

interface FieldsProps {
  options: RecipientOptions;
  channel: string;
  value: RecipientChoice;
  onChange: (value: RecipientChoice) => void;
  onHeir?: (heir: RecipientOptions["heirs"][number] | undefined) => void;
}

/** Mirasçı seçimi, gerekçe ve kamu kurumunda fiziki yolun nedeni. */
export function RecipientDecisionFields({ options, channel, value, onChange, onHeir }: FieldsProps) {
  if (!options.kind) return null;
  if (!options.canDecide) return <p role="alert" className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-700">{ONLY_LAWYER}</p>;
  const estate = options.kind === "ESTATE";
  return (
    <fieldset className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-3">
      <legend className="px-1 text-sm font-medium text-amber-800">{estate ? "Tereke: muhatap mirasçı" : "Kamu kurumu: muhatap kararı"}</legend>
      <p className="text-xs text-amber-700">
        {estate
          ? "Her mirasçı için ayrı evrak ve ayrı gerekçe yazılır. Bütün mirasçılara tebliğ gerekip gerekmediğini siz belirlersiniz."
          : "Kamu kurumunda elektronik tebligat esastır (TK 7/a). Program elektronik tebligat göndermez; siz gönderir, burada kaydını tutarsınız."}
      </p>
      {estate && (
        <label className="block text-sm font-medium">
          Mirasçı *
          <select
            required
            className={field}
            value={value.recipientHeirId ?? ""}
            onChange={(e) => {
              onChange({ ...value, recipientHeirId: e.target.value });
              onHeir?.(options.heirs.find((heir) => heir.id === e.target.value));
            }}
          >
            <option value="">Mirasçıyı seçin</option>
            {options.heirs.map((heir) => <option key={heir.id} value={heir.id}>{heir.name}</option>)}
          </select>
          {!options.heirs.length && <span className="text-xs font-normal text-red-700">Borçlu kartında kayıtlı mirasçı yok. Önce mirasçıları ekleyin.</span>}
        </label>
      )}
      {!estate && !isElectronicChannel(channel) && (
        <label className="block text-sm font-medium">
          Elektronik tebligat neden yapılamıyor? *
          <textarea required rows={2} maxLength={1000} className={field} value={value.electronicNotPossibleReason ?? ""} onChange={(e) => onChange({ ...value, electronicNotPossibleReason: e.target.value })} />
        </label>
      )}
      <label className="block text-sm font-medium">
        Muhatap kararının gerekçesi *
        <textarea required rows={2} maxLength={1000} className={field} value={value.recipientReason ?? ""} onChange={(e) => onChange({ ...value, recipientReason: e.target.value })} />
      </label>
    </fieldset>
  );
}

interface ReviewedTebligat {
  id: string;
  caseId: string;
  caseDebtorId?: string | null;
  recipientName: string;
  channel: string;
  metadata?: { recipientDecision?: RecipientDecision; recipientReview?: RecipientDecision } | null;
}

/** Bekleyen incelemeyi muhatap ve gerekçeyle kapatır (`POST /tebligat/:id/recipient-review`). Tarih alanı bilerek yoktur. */
export function RecipientReviewModal({ tebligat, onClose, onSaved }: { tebligat: ReviewedTebligat; onClose: () => void; onSaved: () => void }) {
  const earlier = tebligat.metadata?.recipientDecision;
  const { options, error: loadError } = useRecipientOptions(tebligat.caseId, tebligat.caseDebtorId ?? undefined);
  const [choice, setChoice] = useState<RecipientChoice>({ electronicNotPossibleReason: earlier?.electronicNotPossibleReason ?? undefined });
  const [name, setName] = useState(earlier?.recipientName ?? tebligat.recipientName);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const res = await api.post(`/tebligat/${tebligat.id}/recipient-review`, {
        reason: choice.recipientReason,
        ...(options?.kind === "ESTATE" ? { recipientHeirId: choice.recipientHeirId } : { recipientName: name, electronicNotPossibleReason: choice.electronicNotPossibleReason }),
      });
      if (res?.data?.message) alert(res.data.message);
      onSaved();
    } catch (err) {
      setError(toActionErrorMessage(err, "İnceleme kapatılamadı."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
      <form onSubmit={submit} role="dialog" aria-label="İncelemeyi kapat" className="bg-white rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-4 space-y-4">
        <h3 className="font-semibold text-lg">İncelemeyi kapat</h3>
        <p className="text-xs text-gray-600">Muhatabı ve gerekçeyi yazın. Bu kayıt tebliğ tarihi yazmaz ve süreyi başlatmaz; süreyi ayrıca izleyin.</p>
        {(loadError || error) && <p role="alert" className="p-2 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">{error ?? loadError}</p>}
        {!options && !loadError && <p className="text-sm text-gray-500">Yükleniyor...</p>}
        {options?.kind === "PUBLIC_INSTITUTION" && options.canDecide && (
          <label className="block text-sm font-medium">
            Muhatap kurum / birim *
            <input required className={field} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        {options && <RecipientDecisionFields options={options} channel={tebligat.channel} value={choice} onChange={setChoice} />}
        <div className="flex gap-2">
          <button type="submit" disabled={saving || !options?.kind || !options.canDecide} className="flex-1 px-4 py-2.5 bg-indigo-500 text-white rounded-lg hover:bg-indigo-600 disabled:opacity-50">
            {saving ? "Kaydediliyor..." : "Kararı kaydet ve kapat"}
          </button>
          <button type="button" onClick={onClose} className="px-4 py-2.5 border border-gray-300 rounded-lg hover:bg-gray-50">Vazgeç</button>
        </div>
      </form>
    </div>
  );
}
