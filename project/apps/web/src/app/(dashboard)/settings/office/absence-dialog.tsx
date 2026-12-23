"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Plus, RefreshCw, X } from "lucide-react";
import {
  cancelAbsence, isTransferItem, readAbsenceWork, readAbsences, saveAbsence, transferAbsenceWork,
  type AbsenceDetails, type AbsenceInput, type AbsencePeriod, type AbsenceWork,
  type DepartureCard, type TransferPlan,
} from "@/lib/office-lifecycle-api";
import { createIdempotencyKey, InsecureEntropyError } from "@/lib/idempotency-key";
import { isCalendarDay, turkeyToday } from "@/lib/turkey-calendar";
import { useSubmitLock } from "@/lib/use-submit-lock";
import { DepartureTransfer, TransferReceipt } from "./departure-work";

/** `readOnly`: pasif kartın geçmişi (FINAL-R01 D03-e). Sunucu yönetim izni bildirse bile pencere hiçbir yazma sunmaz. */
type Props = { person: DepartureCard | null; readOnly?: boolean; onClose: () => void; onChanged: () => void | Promise<void> };
type Candidate = AbsenceDetails["candidates"][number];
type Action =
  | { kind: "edit"; period: AbsencePeriod | null }
  | { kind: "cancel"; period: AbsencePeriod }
  | { kind: "transfer"; period: AbsencePeriod; work: AbsenceWork; revision: number };

const primary = "inline-flex items-center justify-center gap-2 rounded-lg bg-stone-900 px-4 py-2.5 font-medium text-white hover:bg-stone-800 disabled:opacity-50";
const secondary = "inline-flex items-center justify-center gap-2 rounded-lg border border-stone-300 bg-white px-3 py-2 font-medium hover:bg-stone-50 disabled:opacity-50";
const field = "mt-1 block w-full min-w-0 rounded-lg border border-stone-300 bg-white px-2 py-2.5 text-sm focus:border-indigo-600 focus:ring-indigo-600";
const formatDay = (day: string) => day.split("-").reverse().join(".");
const dates = (p: AbsencePeriod) => formatDay(p.startsAt) + (p.endsAt ? " → İşe dönüş " + formatDay(p.endsAt) : " · Açık uçlu");

function recipients(candidates: Candidate[], person: DepartureCard) {
  const key = (card: Candidate) => card.cardType + ":" + card.label.trim().replace(/\s+/g, " ").toLocaleLowerCase("tr-TR");
  const counts = new Map<string, number>();
  for (const c of candidates) counts.set(key(c), (counts.get(key(c)) ?? 0) + 1);
  return candidates.filter(c => c.cardType !== person.cardType || c.cardId !== person.cardId)
    .map(c => counts.get(key(c))! < 2 ? c : { ...c, label: c.label + " · Kart " + c.cardId });
}

function PeriodEditor({ prior, candidates, onBack, onSave }: {
  prior: AbsencePeriod | null; candidates: Candidate[]; onBack: () => void; onSave: (body: AbsenceInput) => void;
}) {
  const [start, setStart] = useState(prior?.startsAt ?? turkeyToday());
  const [end, setEnd] = useState(prior?.endsAt ?? "");
  const [substitute, setSubstitute] = useState(prior?.substituteUserId ?? "");
  const validDays = isCalendarDay(start) && (!end || (isCalendarDay(end) && start < end));
  const stale = !!substitute && !candidates.some(c => c.userId === substitute);
  return (
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault();
      if (validDays && !stale) onSave({ startsAt: start, endsAt: end || null, substituteUserId: substitute || null });
    }}>
      <h3 className="font-semibold text-stone-950">{prior ? "İzni düzenle" : "Yeni izin"}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="min-w-0">Başlangıç
          <input className={field} type="date" value={start} required onChange={e => setStart(e.target.value)} />
        </label>
        <label className="min-w-0">İşe dönüş
          <input className={field} type="date" value={end} onChange={e => setEnd(e.target.value)} />
        </label>
      </div>
      <p className="text-xs leading-5 text-stone-600">İstanbul takvimine göre başlangıç günü izne dahildir. İşe dönüş günü izin biter. Dönüş tarihi belli değilse boş bırakın.</p>
      {!validDays && <p role="alert" className="text-red-800">Başlangıcı ve varsa daha sonraki bir dönüş gününü seçin.</p>}
      <label className="block">Vekil (öneri)
        <select aria-label="Vekil (öneri)" className={field} value={substitute} onChange={e => setSubstitute(e.target.value)}>
          <option value="">Vekil önerme</option>
          {stale && <option value={substitute} disabled>Önceki vekil artık listede yok</option>}
          {candidates.map(c => c.userId && <option key={c.userId} value={c.userId}>
            {c.label} · {c.cardType === "LAWYER" ? "Avukat" : "Personel"}
          </option>)}
        </select>
      </label>
      <p className="text-xs text-stone-600">Vekil önerisi yetki vermez. İşleri devretmek için ayrıca seçim ve onay gerekir.</p>
      <div className="flex justify-end gap-2">
        <button type="button" className={secondary} onClick={onBack}>Vazgeç</button>
        <button type="submit" className={primary} disabled={!validDays || stale}>Kaydet</button>
      </div>
    </form>
  );
}

function readError(status?: number) {
  if (status === 401 || status === 403) return "Bu işlem için yetkiniz yok.";
  if (status === 404) return "Kişi veya izin kaydı bulunamadı.";
  return "Bilgiler yüklenemedi. Yeniden deneyin.";
}

export function AbsenceDialog(props: Props) {
  const person = props.person;
  return <AbsenceSession key={person ? person.cardType + ":" + person.cardId : "self"} {...props} />;
}

function AbsenceSession({ person, readOnly, onClose, onChanged }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const notify = useRef(onChanged);
  useEffect(() => { notify.current = onChanged; }, [onChanged]);
  // Kart anahtarı değiştiğinde tüm oturum yenilenir. Üst listenin tekrar çizilmesi formu sıfırlamaz.
  const [source] = useState(person);
  const retry = useRef<{ body: string; id: string } | null>(null);
  const { run, isLocked, isMounted } = useSubmitLock();
  const [data, setData] = useState<AbsenceDetails | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [reading, setReading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const busy = reading || pending;
  const managing = !readOnly && !!person && data?.canManage;
  const showHistory = !!person && (data?.canReadHistory ?? managing);
  const candidates = managing ? recipients(data.candidates, person) : [];
  const close = () => { if (!isLocked()) onClose(); };

  function select(next: Action | null) {
    retry.current = null;
    setNotice("");
    setError("");
    setAction(next);
  }

  const load = useCallback(async (workFor?: string, problem = "", message = "") => {
    const request = ++sequence.current;
    const current = () => isMounted() && request === sequence.current;
    retry.current = null;
    setData(null);
    setAction(null);
    setReading(true);
    setNotice(message);
    setError(problem);
    try {
      const result = await readAbsences(source);
      if (!current()) return;
      const period = result.periods.find(p => p.id === workFor && p.active);
      if (workFor && source && result.canManage && period) {
        const work = await readAbsenceWork(source, period.id);
        if (!current()) return;
        if (work.periodVersion !== period.version) {
          setError("İzin dönemi değişti. Listeyi yenileyin.");
          return;
        }
        setAction({ kind: "transfer", period, work, revision: request });
      }
      setData(result);
      return true;
    } catch (cause) {
      if (!current()) return;
      const status = (cause as { status?: number })?.status;
      setError([problem, readError(status)].filter(Boolean).join(" "));
      if (source && (status === 401 || status === 403)) {
        try { await notify.current(); }
        catch { if (current()) setNotice("Kişi listesini ayrıca yenileyin."); }
      }
    } finally {
      if (current()) setReading(false);
    }
  }, [source, isMounted]);

  useEffect(() => {
    const modal = dialog.current!;
    if (modal.showModal) modal.showModal();
    else modal.open = true;
    void load();
    return () => modal.close?.();
  }, [load]);
  useEffect(() => {
    if (!busy && panel.current) {
      panel.current.scrollTop = 0;
      panel.current.focus({ preventScroll: true });
    }
  }, [busy, action]);

  const refreshBadges = async (message = "") => {
    try { await onChanged(); }
    catch { if (isMounted()) setNotice((message + " Kişi listesini ayrıca yenileyin.").trim()); }
  };

  const submit = (write: () => Promise<string>) => run(async () => {
    if (!managing || !action || busy) return;
    setPending(true);
    setError("");
    setNotice("");
    const workFor = action.kind === "transfer" ? action.period.id : undefined;
    try {
      const message = await write();
      if (!isMounted()) return;
      await load(undefined, "", message);
      if (!workFor && isMounted()) await refreshBadges(message);
    } catch (cause) {
      if (!isMounted()) return;
      const failure = cause as { status?: number; body?: { code?: string } };
      const status = failure?.status;
      if (cause instanceof InsecureEntropyError) {
        setError("Güvenli istek kimliği oluşturulamadı. Devir başlatılmadı.");
      } else if (status === 401 || status === 403 || status === 404) {
        select(null);
        setData(null);
        setError(readError(status));
        if (status !== 404) await refreshBadges();
      } else if (status === 409) {
        const issue = failure.body?.code === "ABSENCE_OVERLAP" ? "İzin mevcut bir dönemle çakışıyor."
          : failure.body?.code === "ABSENCE_STALE" ? "İzin dönemi değişti."
          : failure.body?.code === "SUBSTITUTE_ON_LEAVE" ? "İzinli devralan seçilemez."
          : failure.body?.code === "REPLACEMENT_NOT_ASSIGNED_TO_CASES" ? "Devralanın dosya üyeliği gerekli."
          : failure.body?.code === "NO_ELIGIBLE_REVIEWER" || failure.body?.code === "TASK_REVIEW_NO_ELIGIBLE_REVIEWER"
            ? "Uygun bağımsız kontrolcü bulunamadı."
          : "İşler veya kişi uygunluğu değişti.";
        await load(workFor, issue + " Güncel bilgileri kontrol edin.");
        if (!workFor && isMounted()) await refreshBadges();
      } else if (status === 400) {
        setError(workFor ? "Devralanı, hesap durumunu ve dosya üyeliğini kontrol edin." : "Tarihleri ve vekil seçimini kontrol edin.");
      } else if (workFor) {
        setError("Devir sonucu doğrulanamadı. Aynı seçimlerle yeniden deneyebilir veya listeyi yenileyebilirsiniz.");
      } else {
        // Tarih yazımında istek anahtarı yok. Sonuç belirsizse önce tekrar oku.
        select(null);
        setData(null);
        setError("İşlem sonucu doğrulanamadı. Yeni işlemden önce listeyi yenileyin.");
      }
    } finally {
      if (isMounted()) setPending(false);
    }
  });

  function send(plan: TransferPlan, expected: number) {
    if (!person || action?.kind !== "transfer") return;
    void submit(async () => {
      const command = { ...plan, fingerprint: action.work.fingerprint };
      const body = JSON.stringify(command);
      if (retry.current?.body !== body) retry.current = { body, id: createIdempotencyKey() };
      const result = await transferAbsenceWork(person, action.period.id, { ...command, requestId: retry.current.id }, expected);
      return (result.transferred - result.unassigned) + " iş devredildi, " + result.unassigned + " görev atamasız bırakıldı." +
        (result.addedToCase ? " Avukat dosyaya eklendi. Vekâletini kontrol edin." : "");
    });
  }

  return (
    <dialog ref={dialog} aria-labelledby="absence-title" aria-modal="true"
      onCancel={event => { event.preventDefault(); close(); }}
      className="m-auto w-[calc(100%-1.5rem)] max-w-2xl overflow-hidden rounded-2xl bg-white p-0 text-sm text-stone-800 shadow-2xl backdrop:bg-stone-950/45">
      <div className="flex max-h-[90dvh] min-h-0 flex-col">
        <header className="flex items-start justify-between gap-2 border-b border-stone-200 p-4 sm:p-5">
          <div className="min-w-0">
            <h2 id="absence-title" className="text-lg font-semibold tracking-tight text-stone-950">{!person ? "İzinlerim" : readOnly ? "İzin geçmişi" : "İzin yönetimi"}</h2>
            {person && <p className="mt-1 break-words text-stone-600">{person.label} · {person.cardType === "LAWYER" ? "Avukat" : "Personel"}</p>}
          </div>
          <button type="button" disabled={pending} className="rounded-lg p-2 hover:bg-stone-100" aria-label="Kapat" onClick={close}>
            <X aria-hidden size={19} />
          </button>
        </header>
        <div ref={panel} tabIndex={-1} className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4 outline-none [overflow-wrap:anywhere] sm:p-5">
          <p className="text-sm text-stone-600">{readOnly
            ? "Pasif kartın kayıtları yalnız görüntülenir. Bu pencerede değişiklik yapılamaz."
            : "İzin hesabı kapatmaz. İşler kendiliğinden devredilmez ve izin bitiminde geri dönmez."}</p>
          {readOnly && data?.canManage && <p role="status" className="rounded-lg bg-amber-50 p-3 text-amber-950">Bu kart artık pasif değil. Pasif listeyi kapatıp yeniden açın.</p>}
          {notice && <p role="status" className="rounded-lg bg-emerald-50 p-3 text-emerald-900">{notice}</p>}
          {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-red-900">{error}</p>}
          {reading && <p role="status">Bilgiler yükleniyor…</p>}
          {!reading && <fieldset disabled={pending} className="min-w-0 space-y-4">
            {action?.kind !== "cancel" && action?.kind !== "edit" && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button type="button" className={secondary} onClick={async () => {
                  if (await load(action?.period.id) && person && isMounted()) await refreshBadges();
                }}>
                  <RefreshCw aria-hidden size={15} /> Yenile
                </button>
                {data && <span className="text-xs text-stone-600">Durum tarihi · {formatDay(data.asOf)}</span>}
                {managing && !action && <button type="button" className={primary} onClick={() => select({ kind: "edit", period: null })}>
                  <Plus aria-hidden size={16} /> İzin ekle
                </button>}
                {action && <button type="button" className={secondary} onClick={() => select(null)}>İzinlere dön</button>}
              </div>
            )}
            {!action && data && (
              data.periods.length === 0 ? <p className="rounded-xl bg-stone-50 p-5 text-center text-stone-600">İzin kaydı yok.</p> :
              <ul className="space-y-3" aria-label="İzin dönemleri">
                {data.periods.map(p => (
                  <li key={p.id} className="space-y-3 rounded-xl border border-stone-200 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-start gap-2">
                        <CalendarDays className="mt-0.5 shrink-0 text-stone-500" aria-hidden size={16} />
                        <p className="font-semibold">{dates(p)}</p>
                      </div>
                      <span className={"rounded-full px-2 py-1 text-xs font-medium " + (p.active ? "bg-indigo-50 text-indigo-800" : "bg-stone-100 text-stone-600")}>
                        {p.cancelled ? "İptal edildi" : p.active ? "İzinli" : p.startsAt > data.asOf ? "Planlandı" : "Sona erdi"}
                      </span>
                    </div>
                    {p.substituteUserId && <p className="text-stone-600">Önerilen vekil · {candidates.find(c => c.userId === p.substituteUserId)?.label ?? p.substituteLabel ?? "Kayıt görüntülenemiyor"}</p>}
                    {showHistory && p.historyRestricted && <p className="text-sm text-amber-900">Devir geçmişi kısıtlı. Yalnızca erişebildiğiniz kayıtlar gösterilir.</p>}
                    {showHistory && p.transfers.length > 0 && <div className="space-y-1 rounded-lg bg-stone-50 p-3 text-xs">
                      <h4 className="font-semibold">Önceki devirler</h4>
                      {p.transfers.map((row, index) => <TransferReceipt key={index} row={row} />)}
                    </div>}
                    {managing && !p.cancelled && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className={secondary} onClick={() => select({ kind: "edit", period: p })}>Düzenle</button>
                        <button type="button" className="rounded-lg p-2 text-red-800 hover:bg-red-50" onClick={() => select({ kind: "cancel", period: p })}>İzni iptal et</button>
                        {p.active && <button type="button" className={primary + " sm:ml-auto"} onClick={() => void load(p.id)}>İşleri devret</button>}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {managing && action?.kind === "edit" && <PeriodEditor
              prior={action.period} candidates={candidates} onBack={() => select(null)}
              onSave={body => void submit(async () => {
                await saveAbsence(person, body, action.period);
                return "İzin kaydedildi.";
              })} />}
            {managing && action?.kind === "cancel" && <section className="space-y-3 rounded-xl bg-amber-50 p-4 text-amber-950">
              <h3 className="font-semibold">İzin iptal edilsin mi?</h3>
              <p>{dates(action.period)}</p>
              <p>Önceki devirler geri alınmaz.</p>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className={secondary} onClick={() => select(null)}>Vazgeç</button>
                <button type="button" className={primary} onClick={() => void submit(async () => {
                  await cancelAbsence(person, action.period);
                  return "İzin iptal edildi.";
                })}>İptali onayla</button>
              </div>
            </section>}
            {managing && action?.kind === "transfer" && <>
              <p className="font-medium">{dates(action.period)}</p>
              {action.period.substituteUserId && <p>Önerilen vekil · {candidates.find(c => c.userId === action.period.substituteUserId)?.label ?? action.period.substituteLabel}</p>}
              {action.work.restricted.length > 0 && <p className="rounded-lg bg-amber-50 p-3 text-amber-950">Görünüm kısıtlı. Yalnızca erişebildiğiniz işler gösterilir.</p>}
              {action.work.counts.transfer === 0
                ? <p>{action.work.restricted.length ? "Görünen işler arasında devredilecek iş yok." : "Devredilecek iş yok."}</p>
                : <DepartureTransfer key={action.revision} items={action.work.items.filter(isTransferItem)} person={person} candidates={candidates}
                    canAdd={action.work.canAddToCase} busy={busy} onEdit={() => { retry.current = null; setError(""); }} onTransfer={send} />}
            </>}
          </fieldset>}
        </div>
      </div>
    </dialog>
  );
}
