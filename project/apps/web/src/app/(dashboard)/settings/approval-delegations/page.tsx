"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, CalendarClock, RefreshCw, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { isCalendarDay, TURKEY_CALENDAR_TIME_ZONE } from "@/lib/turkey-calendar";
import { useSubmitLock } from "@/lib/use-submit-lock";
import {
  createApprovalDelegation, getApprovalDelegations, getDelegationCandidates, revokeApprovalDelegation,
  type ApprovalDelegation, type CreateDelegation, type DelegationCandidate,
} from "@/lib/work-distribution-api";

type Action = CreateDelegation["actionCodes"][number];
type Change =
  | { kind: "create"; input: CreateDelegation; previousIds: Set<string> }
  | { kind: "revoke"; id: string };
type Notice = { text: string; error?: boolean };
type View = "Tümü" | "Gelen" | "Giden";

const actionLabels: Record<Action, string> = {
  CHANGE_STATUS: "Dosya durumu değişikliği",
  EXPENSE_REQUEST_SEND: "Masraf talebini müvekkile gönderme",
};
const statusLabels = {
  ACTIVE: ["Etkin", "bg-emerald-50 text-emerald-800"],
  SCHEDULED: ["Planlandı", "bg-blue-50 text-blue-800"],
  REVOKED: ["Geri alındı", "bg-slate-100 text-slate-700"],
  EXPIRED: ["Süresi doldu", "bg-slate-100 text-slate-700"],
  INVALID: ["Geçersiz", "bg-amber-50 text-amber-900"],
};
const displayDate = new Intl.DateTimeFormat("tr-TR", {
  timeZone: TURKEY_CALENDAR_TIME_ZONE, day: "2-digit", month: "short", year: "numeric",
  hour: "2-digit", minute: "2-digit",
});
const fieldStyle = "mt-1 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal";
const unknownUser = "Kimliği doğrulanamayan kullanıcı";

function displayName(value: string | null | undefined, userId: string) {
  const name = value?.trim();
  return name && name !== userId && !/@|\d{8,}|https?:|[<>]/i.test(name) ? name : unknownUser;
}

function candidateName(candidate: DelegationCandidate) {
  return displayName([candidate.name, candidate.surname].join(" "), candidate.userId);
}

function instant(value: string) {
  // datetime-local tarayıcının bulunduğu bölgeye çevrilmeden Türkiye saati olarak yorumlanır.
  return isCalendarDay(value.slice(0, 10)) ? Date.parse(value + "+03:00") : NaN;
}

function statusOf(error: unknown) {
  return (error as { status?: number } | null)?.status;
}

// İptal aynı kayıtla, oluşturma ise yalnız işlem öncesinde bulunmayan ve kapsamı tam eşleşen satırla doğrulanır.
function matches(row: ApprovalDelegation, change: Change, actorId: string) {
  if (row.delegatorUserId !== actorId) return false;
  if (change.kind === "revoke") return row.id === change.id && row.status === "REVOKED";
  const { input, previousIds } = change;
  return !previousIds.has(row.id) && row.delegateUserId === input.delegateUserId &&
    Date.parse(row.startsAt) === Date.parse(input.startsAt) && Date.parse(row.endsAt) === Date.parse(input.endsAt) &&
    row.actionCodes.length === input.actionCodes.length && input.actionCodes.every(code => row.actionCodes.includes(code));
}

function rejection(status?: number) {
  switch (status) {
    case 400: return "Devir bilgilerini ve tarih aralığını kontrol edin.";
    case 401: return "Oturum doğrulanamadı.";
    case 403: return "Bu işlem için yetkiniz yok.";
    case 404: return "Devir veya avukat bulunamadı.";
    case 409: return "Bu kişi ve işlem için çakışan bir devir var.";
  }
}

export default function ApprovalDelegationsPage() {
  const { user, loading } = useAuth();
  if (loading) return <p role="status">Yükleniyor…</p>;
  if (!user?.tenantId || !user.id) return <p role="alert">Yetkiniz yok</p>;
  return <Delegations key={user.tenantId + ":" + user.id} actorId={user.id} />;
}

function Delegations({ actorId }: { actorId: string }) {
  const { run, isMounted } = useSubmitLock();
  const [rows, setRows] = useState<ApprovalDelegation[]>([]);
  const [candidates, setCandidates] = useState<DelegationCandidate[]>([]);
  const [listError, setListError] = useState("");
  const [candidateError, setCandidateError] = useState("");
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<Change[]>([]);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [view, setView] = useState<View>("Tümü");
  const [target, setTarget] = useState("");
  const [codes, setCodes] = useState<Action[]>([]);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");

  function clearForm() {
    setTarget("");
    setCodes([]);
    setStart("");
    setEnd("");
  }

  const read = useCallback(async (pending: Change[] = [], showConfirmation = true) => {
    setBusy(true);
    setConfirmId(null);
    const [list, eligible] = await Promise.allSettled([
      getApprovalDelegations(actorId), getDelegationCandidates(),
    ]);
    if (!isMounted()) return;
    setBusy(false);
    if (list.status === "rejected") {
      setRows([]);
      setCandidates([]);
      setListError(statusOf(list.reason) === 403 ? "Yetkiniz yok" : "Devirler yüklenemedi.");
      return;
    }
    setListError("");
    setRows(list.value);
    if (eligible.status === "fulfilled") {
      const available = eligible.value.filter(person => person.userId !== actorId);
      setCandidates(available);
      setCandidateError("");
      setTarget(id => available.some(person => person.userId === id && candidateName(person) !== unknownUser) ? id : "");
    } else {
      setCandidates([]);
      setTarget("");
      setCandidateError(statusOf(eligible.reason) === 403 ? "Devir oluşturma yetkiniz yok." : "Uygun avukatlar yüklenemedi.");
    }
    if (pending.length) {
      const remaining = pending.filter(change => !list.value.some(row => matches(row, change, actorId)));
      setUnconfirmed(remaining);
      if (pending.some(change => change.kind === "create") && !remaining.some(change => change.kind === "create")) clearForm();
      // Başka bir sonuç kesinleşmişse önceki bir isteğin teyidi bu mesajı değiştiremez.
      if (!remaining.length && showConfirmation) {
        setNotice({ text: pending.some(change => change.kind === "create") ? "Eşleşen devir kaydı doğrulandı." : "Geri alma doğrulandı." });
      }
    }
  }, [actorId, isMounted]);

  useEffect(() => { void run(() => read()); }, [read, run]);

  function write(change: Change) {
    if (busy || listError || (change.kind === "create" ? unconfirmed.length : pendingRevoke(change.id))) return;
    void run(async () => {
      setBusy(true);
      setNotice(null);
      try {
        const result = change.kind === "create"
          ? await createApprovalDelegation(change.input)
          : await revokeApprovalDelegation(change.id);
        if (!isMounted()) return;
        if (!matches(result, change, actorId)) throw new Error("Devir yanıtı doğrulanamadı.");
      } catch (error) {
        if (!isMounted()) return;
        const status = statusOf(error);
        const code = (error as { body?: { code?: string } } | null)?.body?.code;
        const text = status === 409 && code === "APPROVAL_AUTHORITY_CONFLICT"
          ? "Yetki güncelleniyor. Devir listesini kontrol edin." : rejection(status);
        if (text) {
          setNotice({ text, error: true });
          if (status === 401 || status === 403 || status === 404 || status === 409) await read(unconfirmed, false);
          else setBusy(false);
          return;
        }
        const pending = [...unconfirmed, change];
        setUnconfirmed(pending);
        setNotice({ text: "Sonuç doğrulanamadı. İşlem tekrar gönderilmedi. Kontrol etmek için listeyi yenileyin.", error: true });
        await read(pending);
        return;
      }
      if (change.kind === "create") clearForm();
      setNotice({ text: change.kind === "create" ? "Devir oluşturuldu." : "Devir geri alındı." });
      await read(unconfirmed, false);
    });
  }

  function create() {
    const startsAt = instant(start);
    const endsAt = instant(end);
    const invalid = (text: string) => setNotice({ text, error: true });
    if (!candidates.some(person => person.userId === target && candidateName(person) !== unknownUser)) {
      return invalid("Devralan avukatı seçin.");
    }
    if (!codes.length) return invalid("En az bir işlem seçin.");
    if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt)) return invalid("Başlangıç ve bitiş saatlerini girin.");
    if (endsAt <= startsAt) return invalid("Bitiş başlangıçtan sonra olmalıdır.");
    if (endsAt <= Date.now()) return invalid("Bitiş gelecekte olmalıdır.");
    write({
      kind: "create", previousIds: new Set(rows.map(row => row.id)),
      input: { delegateUserId: target, actionCodes: codes, startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString() },
    });
  }

  const disabled = busy || unconfirmed.length > 0;
  const pendingRevoke = (id: string) => unconfirmed.some(change => change.kind === "revoke" && change.id === id);
  const visible = rows.filter(row => view === "Tümü" || (row.delegatorUserId === actorId ? view === "Giden" : view === "Gelen"));
  return (
    <div className="mx-auto max-w-6xl space-y-4 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="rounded-xl bg-indigo-100 p-2.5 text-indigo-700"><ShieldCheck className="h-5 w-5" aria-hidden /></div>
          <div>
            <h1 className="text-xl font-bold">Onay yetkisi devri</h1>
            <p className="text-sm text-slate-600">Tüm tarihler Türkiye saati (UTC+03:00) ile gösterilir.</p>
          </div>
        </div>
        <button type="button" disabled={busy} onClick={() => void run(() => read(unconfirmed))}
          className="flex items-center gap-2 rounded-lg border bg-white px-3 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50">
          <RefreshCw className={busy ? "h-4 w-4 animate-spin" : "h-4 w-4"} aria-hidden /> Yenile
        </button>
      </header>

      {unconfirmed.length > 0 && <p className="text-sm text-amber-900">Sonucu beklenen işlem sayısı {unconfirmed.length}. Durumu kontrol etmek için Yenile’yi seçin.</p>}
      {notice && <p role={notice.error ? "alert" : "status"} className={notice.error
        ? "rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        : "rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800"}>{notice.text}</p>}

      {listError ? (
        <p role="alert" className="rounded-xl border bg-white p-6 text-center text-sm text-red-700">{listError}</p>
      ) : busy && !rows.length && !candidates.length ? (
        <p role="status" className="p-6 text-center text-sm text-slate-500">Devirler yükleniyor…</p>
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.55fr)]">
          <section className="min-w-0 rounded-xl border bg-white p-5 shadow-sm" aria-labelledby="create-title">
            <h2 id="create-title" className="font-semibold">Yeni devir</h2>
            <p className="mt-1 text-sm text-slate-600">
              Yalnızca seçilen işlemlerin onay kararını devredersiniz. Dosya erişimi, mali haklar ve işlemi yürütme yetkisi değişmez.
            </p>
            {candidateError ? <p className="mt-4 text-sm text-amber-800" role="alert">{candidateError}</p>
              : !candidates.length ? <p className="mt-4 text-sm text-slate-600">Devir için uygun avukat bulunamadı.</p>
              : (
                <form onSubmit={event => { event.preventDefault(); create(); }}>
                  <fieldset disabled={disabled} className="mt-5 min-w-0 space-y-4 text-sm disabled:opacity-60">
                    <label className="block font-medium" htmlFor="delegate">
                      Devralan avukat
                      <select id="delegate" value={target} onChange={event => setTarget(event.target.value)} className={fieldStyle}>
                        <option value="">Avukat seçin</option>
                        {candidates.map(person => (
                          <option key={person.userId} value={person.userId} disabled={candidateName(person) === unknownUser}>
                            {candidateName(person)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <fieldset className="space-y-2">
                      <legend className="font-medium">İşlemler</legend>
                      {(Object.keys(actionLabels) as Action[]).map(code => (
                        <label key={code} className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 has-[:checked]:border-indigo-300 has-[:checked]:bg-indigo-50">
                          <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-indigo-600" checked={codes.includes(code)}
                            onChange={event => setCodes(event.target.checked ? [...codes, code] : codes.filter(item => item !== code))} />
                          {actionLabels[code]}
                        </label>
                      ))}
                    </fieldset>
                    <label className="block font-medium">
                      Başlangıç
                      <input type="datetime-local" value={start} onChange={event => setStart(event.target.value)} className={fieldStyle} />
                    </label>
                    <label className="block font-medium">
                      Bitiş
                      <input type="datetime-local" value={end} onChange={event => setEnd(event.target.value)} className={fieldStyle} />
                    </label>
                    <button type="submit" className="w-full rounded-lg bg-indigo-600 px-3 py-2.5 font-medium text-white hover:bg-indigo-700">
                      Devir oluştur
                    </button>
                  </fieldset>
                </form>
              )}
          </section>

          <section aria-labelledby="list-title" className="min-w-0 rounded-xl border bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
              <h2 id="list-title" className="font-semibold">Devirlerim</h2>
              <div role="group" aria-label="Devir yönü" className="flex rounded-lg bg-slate-100 p-1">
                {(["Tümü", "Gelen", "Giden"] as const).map(tab => (
                  <button key={tab} type="button" aria-pressed={view === tab} onClick={() => { setView(tab); setConfirmId(null); }}
                    className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 aria-pressed:bg-white aria-pressed:text-indigo-700 aria-pressed:shadow-sm">
                    {tab}
                  </button>
                ))}
              </div>
            </div>
            {visible.length === 0 ? (
              <div className="flex flex-col items-center gap-2 p-10 text-center text-sm text-slate-500">
                <CalendarClock className="h-7 w-7 text-slate-400" aria-hidden />
                <p>{rows.length ? "Bu yönde devir kaydı yok." : "Henüz devir kaydı yok."}</p>
              </div>
            ) : (
              <ul className="divide-y">
                {visible.map(row => {
                  const outgoing = row.delegatorUserId === actorId;
                  const Direction = outgoing ? ArrowUpRight : ArrowDownLeft;
                  const [status, color] = statusLabels[row.status];
                  const person = outgoing
                    ? displayName(row.delegateName, row.delegateUserId)
                    : displayName(row.delegatorName, row.delegatorUserId);
                  const revokeDisabled = busy || pendingRevoke(row.id);
                  const canRevoke = outgoing && row.status !== "REVOKED" && row.status !== "EXPIRED";
                  return (
                    <li key={row.id} className="space-y-2.5 p-4 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="flex items-center gap-1 text-xs font-medium text-slate-500">
                          <Direction className="h-4 w-4" aria-hidden /> {outgoing ? "Giden" : "Gelen"}
                        </span>
                        <strong className="min-w-0 flex-1 break-words font-semibold">{person}</strong>
                        <span className={"rounded-full px-2.5 py-1 text-xs font-medium " + color}>{status}</span>
                      </div>
                      <p>{row.actionCodes.map(code => actionLabels[code]).join(" · ")}</p>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs tabular-nums text-slate-600">
                          <time dateTime={row.startsAt}>{displayDate.format(new Date(row.startsAt))}</time>
                          {" – "}
                          <time dateTime={row.endsAt}>{displayDate.format(new Date(row.endsAt))}</time>
                        </p>
                        {canRevoke && confirmId !== row.id && (
                          <button type="button" disabled={revokeDisabled} onClick={() => setConfirmId(row.id)}
                            className="rounded-md border px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                            Geri al
                          </button>
                        )}
                      </div>
                      {canRevoke && confirmId === row.id && (
                        <div className="flex flex-wrap items-center gap-3 rounded-lg bg-red-50 p-3 text-sm">
                          <span className="mr-auto">Bu devir geri alınsın mı?</span>
                          <button type="button" disabled={revokeDisabled} onClick={() => setConfirmId(null)}>Vazgeç</button>
                          <button type="button" disabled={revokeDisabled} onClick={() => write({ kind: "revoke", id: row.id })}
                            className="rounded-md bg-red-700 px-3 py-1.5 font-medium text-white">Evet, geri al</button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
