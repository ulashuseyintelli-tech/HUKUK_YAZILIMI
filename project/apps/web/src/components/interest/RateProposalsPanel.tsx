"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { toActionErrorMessage } from "@/lib/action-error";
import { rateProposals, type ManualRateEntry, type OfficialValueKind, type RateProposal, type RateProposals } from "@/lib/api/interest-rates";
import { RateDocumentButton } from "./RateDocumentButton";
import { CALCULATION_METHOD, day, lira, percent, period, turkishDay } from "./rate-format";

const KINDS: Array<{ kind: OfficialValueKind; label: string }> = [
  { kind: "LEGAL_3095", label: "Kanuni faiz" },
  { kind: "COMMERCIAL_AVANS_3095_2_2", label: "Avans faizi" },
  { kind: "TTK_1530", label: "TTK m.1530 geç ödeme faizi" },
  { kind: "TTK_1530_ASGARI_GIDERIM", label: "TTK m.1530 asgari giderim tutarı" },
];
const ORIGIN: Record<RateProposal["origin"], string> = {
  ELLE: "Elle girildi", KAYITLI_TARIHCE: "Yazılımdaki resmî tarihçe", RESMI_KAYNAK_DENETIMI: "Otomatik resmî kaynak denetimi",
};
const STATUS: Record<RateProposal["status"], string> = {
  BEKLIYOR: "Bekliyor", ONAYLANDI: "Onaylandı", REDDEDILDI: "Reddedildi", GECERSIZ: "Yerine yeni aday hazırlandı", YERINE_GECILDI: "Onaylandı, sonra yerine yeni sürüm yazıldı",
};
const valueText = (row: RateProposal) => (row.amount !== null ? lira(row.amount) : percent(row.annualRate ?? 0));
const INPUT = "mt-1 block w-full rounded border px-2 py-1 text-sm";
const BUTTON = "rounded border px-3 py-1.5 text-sm disabled:opacity-50";

/** Yazılan sayı; Türkçe virgül kabul edilir. Okunamazsa NaN: sunucuya gönderilmez. */
const parseNumber = (text: string): number => {
  const clean = text.trim();
  return /^\d+([.,]\d{1,2})?$/.test(clean) ? Number(clean.replace(",", ".")) : NaN;
};

/**
 * Resmî oran adayları: hazırlama, belge, onay, ret. Aday hesaba girmez; yalnız onayla yürürlüğe girer. Her tür kendi kutusunda, ayrı
 * karara bağlanır.
 *
 * <remarks>Çağrıldığı yer: Ayarlar > Faiz Oranları; yalnız mali yetki sahibine (`canChange`) gösterilir, sunucu ayrıca denetler.</remarks>
 */
export function RateProposalsPanel({ onApproved }: { onApproved: () => void }) {
  const [data, setData] = useState<RateProposals | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await rateProposals.list());
    } catch (e) {
      setData(null);
      setError(toActionErrorMessage(e, "Oran adayları yüklenemedi."));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  /** İşlem sürerken ikinci istek gönderilmez; sonuç ne olursa olsun liste sunucudan yeniden okunur. */
  const run = async (work: () => Promise<string>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
      return true;
    } catch (e) {
      setError(toActionErrorMessage(e, "İşlem tamamlanamadı."));
      return false;
    } finally {
      await load();
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="oran-adaylari" className="mb-8 rounded-lg border border-blue-200 bg-white p-4">
      <h2 id="oran-adaylari" className="text-lg font-semibold">Onay bekleyen resmî oranlar</h2>
      <p className="mt-1 text-sm text-gray-600">
        Aday, siz kaynak belgesiyle onaylayana kadar hiçbir hesapta kullanılmaz. Her tür ayrı onaylanır.
        {data && ` Otomatik resmî kaynak denetimi ${data.automaticCheck ? "açık; yalnız aday hazırlar" : "kapalı"}.`}
      </p>
      {error && <p role="alert" className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {notice && <p role="status" className="mt-3 rounded border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">{notice}</p>}

      {data && data.pending.length === 0 && <p className="mt-3 text-sm text-gray-500">Bekleyen aday yok.</p>}
      {data && KINDS.map(({ kind, label }) => {
        const rows = data.pending.filter((row) => row.kind === kind);
        return rows.length === 0 ? null : (
          <PendingGroup
            key={`${kind}-${rows.map((row) => row.id).join()}`} label={label} rows={rows} busy={busy}
            onAttach={(ids, file) => run(async () => {
              const document = await rateProposals.uploadDocument(file);
              return `Belge ${(await rateProposals.attachDocument(ids, document.id)).updated} adaya eklendi.`;
            })}
            onDecide={async (ids, reason, approve) => {
              const done = await run(async () => approve
                ? `${label}: ${(await rateProposals.approve(ids, reason)).approved} kayıt onaylandı ve yürürlüğe girdi.`
                : `${label}: ${(await rateProposals.reject(ids, reason)).rejected} aday reddedildi.`);
              if (done && approve) onApproved();
            }}
          />
        );
      })}

      <div className="mt-4 border-t pt-4">
        <h3 className="text-sm font-semibold">Yazılımdaki doğrulanmış resmî tarihçeden aday hazırla</h3>
        <p className="text-sm text-gray-600">Büroda eksik ya da farklı olan dönemler listelenir. Kaynak belgesini siz eklersiniz.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {KINDS.map(({ kind, label }) => (
            <button key={kind} type="button" disabled={busy} className={BUTTON}
              onClick={() => run(async () => {
                const { prepared } = await rateProposals.prepareCatalog(kind);
                return prepared > 0 ? `${label}: ${prepared} aday hazırlandı.` : `${label}: hazırlanacak yeni aday yok.`;
              })}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <ManualEntry busy={busy} onSubmit={(entry, file) => run(async () => {
        const document = await rateProposals.uploadDocument(file);
        const { prepared } = await rateProposals.prepare({ ...entry, documentId: document.id });
        return prepared > 0 ? "Aday hazırlandı. Yürürlüğe girmesi için onaylayın." : "Aynı değerli aday zaten bekliyor.";
      })} />

      {data && data.decided.length > 0 && (
        <details className="mt-4 border-t pt-3 text-sm">
          <summary className="cursor-pointer text-gray-700">Son kararlar ({data.decided.length})</summary>
          <ul className="mt-2 space-y-1">
            {data.decided.map((row) => (
              <li key={row.id}>
                {row.decidedAt ? turkishDay(row.decidedAt) : ""} · {STATUS[row.status]}: {row.name}, {period(row)}, {valueText(row)} · {row.decidedBy} · Gerekçe: {row.decisionReason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function PendingGroup({ label, rows, busy, onAttach, onDecide }: {
  label: string; rows: RateProposal[]; busy: boolean;
  onAttach: (ids: string[], file: File) => void;
  onDecide: (ids: string[], reason: string, approve: boolean) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [asking, setAsking] = useState(false);
  const chosen = rows.filter((row) => selected.includes(row.id));
  const undocumented = chosen.filter((row) => !row.document).length;
  const ready = !busy && chosen.length > 0 && reason.trim() !== "";
  const toggle = (id: string) => { setAsking(false); setSelected((now) => (now.includes(id) ? now.filter((item) => item !== id) : [...now, id])); };
  return (
    <fieldset className="mt-4 rounded border p-3">
      <legend className="px-1 text-sm font-semibold">{label}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={chosen.length === rows.length} onChange={(e) => { setAsking(false); setSelected(e.target.checked ? rows.map((row) => row.id) : []); }} /> Tümünü seç
      </label>
      <ul className="mt-2 divide-y">
        {rows.map((row) => (
          <li key={row.id} className="flex gap-3 py-2 text-sm">
            <input type="checkbox" className="mt-1" aria-label={`${label}, ${period(row)}`} checked={selected.includes(row.id)} onChange={() => toggle(row.id)} />
            <div>
              <p><span className="font-medium">{period(row)}: {valueText(row)}</span> · Şimdiki kayıt: {row.previousVersion ?? "yok"}</p>
              <p className="text-gray-600">
                <a href={row.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline">{row.source}</a>
                {row.gazetteDate && ` · Resmî Gazete ${day(row.gazetteDate)}, sayı ${row.gazetteNumber}`} · Görüldü: {day(row.verifiedAt)}
              </p>
              <p className="text-xs text-gray-500">{CALCULATION_METHOD[row.calculationMethod] ?? "Diğer"} · {ORIGIN[row.origin]} · {row.preparedBy}, {turkishDay(row.preparedAt)} · {row.preparedReason}</p>
              {row.document ? <RateDocumentButton id={row.document.id} /> : <p className="text-xs font-medium text-amber-800">Kaynak belgesi eklenmedi; onaylanamaz.</p>}
            </div>
          </li>
        ))}
      </ul>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          Seçilenlere kaynak belgesi ekle (PDF, PNG, JPEG)
          <input type="file" accept=".pdf,.png,.jpg,.jpeg" disabled={busy || chosen.length === 0} className={INPUT}
            onChange={(e) => { const file = e.target.files?.[0]; if (file) onAttach(chosen.map((row) => row.id), file); }} />
        </label>
        <label className="text-sm">
          Karar gerekçesi
          <input type="text" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} className={INPUT} />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {asking ? (
          <>
            <span className="text-sm">{chosen.length} kayıt yürürlüğe girecek. Bu dönemlerin hesapları yeni değeri kullanır; önceki sürüm saklanır.</span>
            <button type="button" disabled={!ready} className={`${BUTTON} bg-blue-600 text-white`} onClick={() => { setAsking(false); onDecide(chosen.map((row) => row.id), reason.trim(), true); }}>Evet, onayla</button>
            <button type="button" className={BUTTON} onClick={() => setAsking(false)}>Vazgeç</button>
          </>
        ) : (
          <>
            <button type="button" disabled={!ready || undocumented > 0} className={`${BUTTON} bg-blue-600 text-white`} onClick={() => setAsking(true)}>Seçilenleri onayla</button>
            <button type="button" disabled={!ready} className={BUTTON} onClick={() => onDecide(chosen.map((row) => row.id), reason.trim(), false)}>Seçilenleri reddet</button>
            <span className="text-xs text-gray-600">
              {chosen.length === 0 ? "Aday seçin." : undocumented > 0 ? `Seçilen ${undocumented} adayın kaynak belgesi yok.` : reason.trim() === "" ? "Gerekçe yazın." : `${chosen.length} aday seçili.`}
            </span>
          </>
        )}
      </div>
    </fieldset>
  );
}

const EMPTY = { kind: "COMMERCIAL_AVANS_3095_2_2" as OfficialValueKind, year: "", half: "1", december: "", june: "", percent: "", amount: "", seenOn: "", sourceUrl: "", gazetteDate: "", gazetteNumber: "", reason: "" };

function ManualEntry({ busy, onSubmit }: { busy: boolean; onSubmit: (entry: Omit<ManualRateEntry, "documentId">, file: File) => Promise<boolean> }) {
  const [form, setForm] = useState(EMPTY);
  const [file, setFile] = useState<File | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const set = (change: Partial<typeof EMPTY>) => setForm((now) => ({ ...now, ...change }));
  const derived = form.kind === "LEGAL_3095" || form.kind === "COMMERCIAL_AVANS_3095_2_2";
  const amount = form.kind === "TTK_1530_ASGARI_GIDERIM";
  const second = derived && form.half === "2";
  const rateName = form.kind === "LEGAL_3095" ? "reeskont" : "avans";
  const year = /^\d{4}$/.test(form.year) ? Number(form.year) : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const numbers = derived ? [form.december, ...(second ? [form.june] : [])] : [amount ? form.amount : form.percent];
    const parsed = numbers.map(parseNumber);
    if (!year) return setProblem("Yılı dört haneyle yazın.");
    if (parsed.some(Number.isNaN)) return setProblem(amount ? "Tutarı rakamla yazın (örnek: 1234,50)." : "Oranı yüzde olarak yazın (örnek: 12,50).");
    if (!file) return setProblem("Kaynak belgesini seçin.");
    setProblem(null);
    const done = await onSubmit({
      kind: form.kind, year, seenOn: form.seenOn, sourceUrl: form.sourceUrl.trim(), reason: form.reason.trim(),
      ...(derived ? { half: second ? 2 : 1, decemberPercent: parsed[0], ...(second ? { junePercent: parsed[1] } : {}) } : amount ? { amount: parsed[0] } : { percent: parsed[0] }),
      ...(form.gazetteDate ? { gazetteDate: form.gazetteDate } : {}), ...(form.gazetteNumber.trim() ? { gazetteNumber: form.gazetteNumber.trim() } : {}),
    }, file);
    if (done) {
      setForm(EMPTY);
      setFile(null);
      setRound((now) => now + 1); // dosya kutusu boşalsın
    }
  };
  const text = (label: string, key: keyof typeof EMPTY, props: Record<string, unknown> = {}) => (
    <label className="text-sm">{label}<input type="text" value={form[key]} onChange={(e) => set({ [key]: e.target.value })} className={INPUT} required {...props} /></label>
  );

  return (
    <details className="mt-4 border-t pt-3">
      <summary className="cursor-pointer text-sm font-semibold">Yeni resmî oranı elle gir</summary>
      <form onSubmit={submit} className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          Tür
          <select value={form.kind} onChange={(e) => set({ kind: e.target.value as OfficialValueKind })} className={INPUT}>
            {KINDS.map(({ kind, label }) => <option key={kind} value={kind}>{label}</option>)}
          </select>
        </label>
        {text("Yıl", "year", { inputMode: "numeric", maxLength: 4 })}
        {derived ? (
          <>
            <label className="text-sm">
              Dönem
              <select value={form.half} onChange={(e) => set({ half: e.target.value })} className={INPUT}>
                <option value="1">1 Ocak – 30 Haziran</option>
                <option value="2">1 Temmuz – 31 Aralık</option>
              </select>
            </label>
            {text(`31.12.${year ? year - 1 : "önceki yıl"} günkü TCMB ${rateName} oranı (%)`, "december", { inputMode: "decimal" })}
            {second && text(`30.06.${year ?? "o yıl"} günkü TCMB ${rateName} oranı (%)`, "june", { inputMode: "decimal" })}
          </>
        ) : amount ? text("Tebliğdeki asgari giderim tutarı (TL)", "amount", { inputMode: "decimal" }) : text("Tebliğdeki yıllık oran (%)", "percent", { inputMode: "decimal" })}
        {text("Resmî kaynakta gördüğünüz gün", "seenOn", { type: "date" })}
        {text("Resmî kaynağın adresi (https)", "sourceUrl", { type: "url" })}
        {text("Resmî Gazete tarihi", "gazetteDate", { type: "date", required: !derived })}
        {text("Resmî Gazete sayısı", "gazetteNumber", { required: !derived })}
        <label className="text-sm">
          Kaynak belgesi (PDF, PNG, JPEG)
          <input key={round} type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className={INPUT} />
        </label>
        {text("Değişiklik gerekçesi", "reason", { maxLength: 1000 })}
        {derived && <p className="text-xs text-gray-600 sm:col-span-2">Yıllık sonucu siz yazmazsınız; dönemin oranı kanundaki kuralla hesaplanır ve adayda gösterilir.</p>}
        <div className="flex items-center gap-3 sm:col-span-2">
          <button type="submit" disabled={busy} className={BUTTON}>Aday olarak kaydet</button>
          {problem && <p role="alert" className="text-sm text-red-700">{problem}</p>}
        </div>
      </form>
    </details>
  );
}
