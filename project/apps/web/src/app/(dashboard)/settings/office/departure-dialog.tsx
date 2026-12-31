"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, RefreshCw, X } from "lucide-react";
import {
  completeDeparture, freezeDeparture, isTransferItem, readDeparture, transferDeparture,
  type DepartureCard, type DepartureStatus, type TransferPlan,
} from "@/lib/office-lifecycle-api";
import { createIdempotencyKey, InsecureEntropyError } from "@/lib/idempotency-key";
import { useSubmitLock } from "@/lib/use-submit-lock";
import { DepartureNotes, DepartureTransfer } from "./departure-work";
import { TransferHistory } from "./passive-history";

type Props = {
  person: DepartureCard;
  candidates: readonly DepartureCard[];
  candidateWarning?: string;
  activeAtOpen?: boolean;
  /** Pasif kartın ayrılış ve devir kaydı (FINAL-R01 D03-e): pencere hiçbir yazma sunmaz. */
  readOnly?: boolean;
  onClose: () => void;
  onCompleted: () => void | Promise<void>;
};
type Step = "freeze" | "transfer" | "complete";
const conflicts: Record<string, string> = {
  LAST_ACTIVE_ADMIN: "Büronun son etkin yöneticisinin erişimi kapatılamaz.",
  LAST_ACTIVE_PARTNER: "Büronun son etkin ortak avukatının erişimi kapatılamaz.",
  REPLACEMENT_NOT_ASSIGNED_TO_CASES: "Devralan avukat dosya ekibinde yok. Bir ekip üyesi seçin veya yetkiniz varsa dosyaya eklemeyi seçin.",
  OPEN_WORK_REMAINS: "Devredilecek işler var.",
  FINANCE_MANAGER_ACCOUNT_PROTECTED: "Bu kişi büronun mali yetki sahibi; hesabı ekrandan kapatılamaz.",
  TASK_REVIEW_NO_ELIGIBLE_REVIEWER: "Uygun kontrolcü yok. Kontrol yetkilerini gözden geçirin.",
  TRANSFER_REQUEST_CONFLICT: "Bu isteğe ait kayıt değişti.",
};
const primary = "rounded-lg bg-stone-900 px-4 py-2.5 font-medium text-white hover:bg-stone-800 disabled:opacity-50";

export function DepartureDialog(props: Props) {
  // Başka kişinin bekleyen okuması ve yeniden deneme anahtarı yeni karta taşınmaz.
  return <DepartureSession key={props.person.cardType + ":" + props.person.cardId} {...props} />;
}

function DepartureSession({ person, candidates, candidateWarning, activeAtOpen, readOnly, onClose, onCompleted }: Props) {
  const { cardId, cardType } = person;
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const sequence = useRef(0);
  const reconcileCompletion = useRef(!!activeAtOpen);
  const retry = useRef<{ body: string; id: string } | null>(null);
  const { run, isMounted, isLocked } = useSubmitLock();
  const [data, setData] = useState<DepartureStatus | null>(null);
  const [reading, setReading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [checkStatus, setCheckStatus] = useState("");
  const [pending, setPending] = useState<Step | null>(null);
  const [confirm, setConfirm] = useState<"freeze" | "complete" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const busy = reading || !!pending;
  const resetChoices = useCallback(() => {
    retry.current = null;
    setError("");
    setNotice("");
  }, []);

  const refresh = useCallback(async (message = "", freezeId?: string, rejection = "") => {
    const request = ++sequence.current;
    setReading(true);
    setData(null);
    setConfirm(null);
    resetChoices();
    try {
      const result = await readDeparture({ cardType, cardId });
      if (sequence.current !== request || !isMounted()) return;
      if (readOnly && result.state !== "COMPLETED" && result.state !== "INACTIVE") {
        setError("Bu kart artık pasif değil. Pasif listeyi kapatıp yeniden açın.");
        return;
      }
      if (freezeId && (!result.frozen || result.receiptId !== freezeId)) {
        setError("Erişim durumu doğrulanamadı. Listeyi yenileyin.");
        return;
      }
      setData(result);
      setRevision(request);
      setCheckStatus("");
      setNotice(message);
    } catch (cause) {
      if (sequence.current !== request || !isMounted()) return;
      const status = (cause as { status?: number })?.status;
      if (readOnly) return setError(status === 401 || status === 403 ? "Ayrılış kaydını görüntüleme yetkiniz yok." : "Ayrılış kaydı yüklenemedi. Yeniden deneyin.");
      setError((rejection ? rejection + " " : "") + (status === 403 ? "Açık işleri görüntüleme yetkiniz yok." :
        "Açık işler yüklenemedi. Devam etmek için listeyi yenileyin."));
    } finally {
      if (sequence.current === request && isMounted()) setReading(false);
    }
  }, [cardId, cardType, isMounted, readOnly, resetChoices]);

  useEffect(() => {
    const modal = dialog.current!;
    if (modal.showModal) modal.showModal();
    else modal.open = true;
    void refresh();
    return () => modal.close?.();
  }, [refresh]);

  useEffect(() => {
    // Adım değişince kaldırılan düğme odağı sayfa gövdesine bırakmasın.
    if (!busy && !dialog.current?.contains(document.activeElement)) panel.current?.focus({ preventScroll: true });
  }, [busy, confirm, data]);

  const submit = (step: Step, mutate: () => Promise<void>) => run(async () => {
    if (readOnly) return;
    setConfirm(null);
    setPending(step);
    setError("");
    setNotice("");
    try {
      await mutate();
    } catch (cause) {
      if (!isMounted()) return;
      const failure = cause as { status?: number; body?: { code?: string } };
      if (cause instanceof InsecureEntropyError) {
        setError("Güvenli istek kimliği oluşturulamadı. İşlem başlatılmadı.");
      } else if (failure?.status === 409) {
        if (step !== "freeze") setCheckStatus("Devam etmek için güncel erişim durumunu kontrol edin.");
        const reason = conflicts[failure.body?.code ?? ""] || "İşlem sırasında bilgiler değişti.";
        await refresh(reason + " Liste yenilendi. Güncel durumu inceleyin.", undefined, reason);
      } else if (failure?.status === 403 || failure?.status === 401 || failure?.status === 404) {
        setData(null);
        resetChoices();
        if (step !== "freeze") setCheckStatus("Devam etmek için güncel erişim durumunu kontrol edin.");
        // S39 (owner 31.12.2026): ikinci mali yetkilinin hesabını yalnız mali yetki sahibi kapatır.
        setError(failure.body?.code === "FINANCE_AUTHORITY_ACCOUNT_PROTECTED"
          ? "Bu kişi mali yetki taşıyor; hesabını yalnız büronun mali yetki sahibi kapatabilir. Hiçbir değişiklik yapılmadı."
          : "İşlem yetkiniz veya kart erişiminiz doğrulanamadı.");
      } else if (failure?.status === 400) {
        setError("İstek kabul edilmedi. Seçilen kişiyi, etkin hesap durumunu ve dosya üyeliğini kontrol edin.");
      } else {
        if (step !== "transfer") {
          setData(null);
          setCheckStatus("Tekrar işlem yapmadan önce durumu kontrol edin.");
        }
        setError(step === "transfer"
          ? "Devir sonucu doğrulanamadı. Aynı seçimlerle yeniden deneyebilir veya listeyi yenileyebilirsiniz."
          : "İşlem sonucu doğrulanamadı. Devam etmeden önce listeyi yenileyin.");
      }
    } finally {
      if (isMounted()) {
        setPending(null);
        if (panel.current) panel.current.scrollTop = 0;
      }
    }
  });

  const freeze = () => submit("freeze", async () => {
    const receipt = await freezeDeparture(person);
    if (!isMounted()) return;
    setCheckStatus(receipt.state === "FROZEN" ? "Erişim kapatma kaydı alındı." : "Ayrılış kaydı alındı. Bağlı giriş hesabı yok.");
    await refresh("", receipt.receiptId);
  });
  const transfer = (plan: TransferPlan, expected: number) => submit("transfer", async () => {
    if (!data || !("fingerprint" in data) || !data.frozen) return;
    const command = { ...plan, fingerprint: data.fingerprint };
    const body = JSON.stringify(command);
    if (retry.current?.body !== body) retry.current = { body, id: createIdempotencyKey() };
    const result = await transferDeparture(person, { ...command, requestId: retry.current.id }, expected);
    if (!isMounted()) return;
    setCheckStatus("Devir kaydı alındı. Kalan işleri görmek için listeyi yenileyin.");
    const summary = (result.transferred - result.unassigned) + " iş devredildi, " + result.unassigned + " görev atamasız bırakıldı.";
    await refresh(summary + (result.addedToCase ? " Avukat " + result.addedToCase + " dosyaya eklendi. Vekâletini kontrol edin." : ""));
  });
  const complete = () => submit("complete", async () => {
    reconcileCompletion.current = true;
    const result = await completeDeparture(person);
    if (!isMounted()) return;
    reconcileCompletion.current = false;
    setData(result);
    try {
      await onCompleted();
    } catch {
      if (isMounted()) setError("Kart kapatıldı ancak kişi listesi yenilenemedi.");
    }
  });

  // Yanıt kaybolduysa yalnız doğrulanmış kapanış için üst listeyi yenile.
  useEffect(() => {
    if (data?.state !== "COMPLETED" || !reconcileCompletion.current) return;
    reconcileCompletion.current = false;
    void Promise.resolve().then(onCompleted).catch(() => {
      if (isMounted()) setError("Kart kapatıldı ancak kişi listesi yenilenemedi.");
    });
  }, [data, isMounted, onCompleted]);

  const frozen = !!data && "frozen" in data && data.frozen;
  const completed = data?.state === "COMPLETED";
  const passive = data?.state === "INACTIVE";
  const startOnly = data?.state === "NO_ACCOUNT" || data?.state === "ACCOUNT_INACTIVE";
  const work = data?.items.filter(isTransferItem) ?? [];
  const step = completed ? 3 : !frozen ? 0 : work.length ? 1 : 2;
  const close = () => { if (!isLocked()) onClose(); };

  return (
    <dialog ref={dialog} aria-labelledby="departure-title" aria-modal="true"
      onCancel={event => { event.preventDefault(); close(); }}
      className="m-auto w-[calc(100%-1.5rem)] max-w-2xl overflow-hidden rounded-2xl bg-white p-0 text-sm text-stone-800 shadow-2xl backdrop:bg-stone-950/45">
      <div className="flex max-h-[90dvh] min-h-0 flex-col">
        <header className="flex items-start justify-between gap-2 border-b border-stone-200 p-4 sm:p-5">
          <div className="min-w-0">
            <h2 id="departure-title" className="text-lg font-semibold tracking-tight text-stone-950">{readOnly ? "Ayrılış ve devir kaydı" : "Bürodan ayrılış"}</h2>
            <p className="mt-1 break-words text-stone-600">{person.label} · {cardType === "LAWYER" ? "Avukat" : "Personel"}</p>
          </div>
          <button type="button" disabled={!!pending} className="rounded-lg p-2 hover:bg-stone-100" aria-label="Kapat" onClick={close}>
            <X aria-hidden size={19} />
          </button>
        </header>
        {data && !passive && !readOnly && (
          <ol aria-label="Ayrılış adımları" className="grid grid-cols-3 border-b border-stone-200 px-2 sm:px-5">
            {["Erişim", "İş devri", "Tamamlama"].map((title, index) => (
              <li key={title} aria-current={step === index ? "step" : undefined}
                className={"flex items-center justify-center gap-1 border-b-2 py-3 text-xs font-medium sm:gap-2 sm:text-sm " +
                  (step === index ? "border-indigo-700 text-indigo-800" : "border-transparent text-stone-600")}>
                <span className={"grid h-5 w-5 shrink-0 place-items-center rounded-full text-xs " +
                  (index < step ? "bg-emerald-100 text-emerald-900" : index === step ? "bg-indigo-700 text-white" : "bg-stone-100")}>
                  {index < step ? <Check aria-label="Tamamlandı" size={13} /> : index + 1}
                </span>{title}
              </li>
            ))}
          </ol>
        )}
        <div ref={panel} tabIndex={-1} role="region" aria-label={readOnly ? "Ayrılış ve devir kaydı" : "Ayrılış işlemleri"} className="min-h-0 space-y-4 overflow-y-auto overscroll-contain bg-stone-50 p-4 sm:p-5" aria-busy={busy}>
          {readOnly && <p className="text-stone-600">Pasif kartın kayıtları yalnız görüntülenir. Bu pencerede değişiklik yapılamaz.</p>}
          {busy && <p role="status">{pending ? "İşlem doğrulanıyor…" : "Ayrılış durumu yükleniyor…"}</p>}
          {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-red-900">{error}</p>}
          {notice && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950">{notice}</p>}
          {data?.state === "NO_ACCOUNT" && <p>Bağlı giriş hesabı yok. {frozen ? "Ayrılış kaydı oluşturuldu." : "İş devri için ayrılışı başlatın."}</p>}
          {data?.state === "ACCOUNT_INACTIVE" && <p>Giriş hesabı zaten kapalı. İş devri için ayrılışı başlatın.</p>}
          {data?.state === "FROZEN" && <p className="font-medium text-emerald-800">Giriş erişimi kapalı. Kart, ayrılış tamamlanana kadar etkin kalır.</p>}
          {passive && <p>Kart zaten pasif. Bu kart için doğrulanmış bir ayrılış kaydı yok.</p>}
          {completed && <p role="status" className="rounded-lg bg-emerald-50 p-3 font-semibold text-emerald-900">Ayrılış tamamlandı. Kişi kartı pasif.</p>}
          {!data && checkStatus && <p role="status">{checkStatus}</p>}
          {!!data?.restricted.length && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-950">
            Onay veya davet ayrıntıları yalnızca ilgili yetkiyle görülebilir. Bu kayıtların tamamı kontrol edilemedi.
          </p>}
          {/* Erişimi kapatma bu üyelikleri kaldırabilir. İş ve davet ayrıntıları kapalı kalır. */}
          {data && !passive && !completed && !frozen && <DepartureNotes person={person}
            items={data.items.filter(row => row.kind === "OFFICE_RECIPIENT" && (row.lastRecipient || row.scheduled))} />}
          {readOnly && data && <TransferHistory key={revision} cardType={cardType} cardId={cardId} />}
          {!busy && !readOnly && !passive && !completed && !frozen && !confirm && !checkStatus && (
            <section className="space-y-3 rounded-xl border border-stone-200 bg-white p-4">
              <h3 className="font-semibold">{startOnly ? "Ayrılış kaydı" : "Giriş erişimi"}</h3>
              <p>{startOnly ? "Kart, açık işlerin aktarımı için etkin kalır."
                : "Erişimi kapatmak mevcut oturumları sonlandırır. İşler devredilmez ve kişi kartı etkin kalır."}</p>
              {!data && <p className="text-stone-600">Açık işler görüntülenemese de erişimi kapatma yetkisi ayrıca denetlenir.</p>}
              <button type="button" className={primary} onClick={() => setConfirm("freeze")}>
                {startOnly ? "Ayrılışı başlat" : "Erişimi kapat"}
              </button>
            </section>
          )}
          {data && frozen && work.length > 0 && "canAddToCase" in data && (
            <DepartureTransfer key={revision} person={person} candidates={candidates} candidateWarning={candidateWarning} items={work} canAdd={data.canAddToCase}
              busy={busy} onEdit={resetChoices} onTransfer={transfer} />
          )}
          {/* Onay yetkisi kısmi olabilir. Sunucu görülebilen talepleri ayrıca döndürür. */}
          {data && (frozen || completed) && <DepartureNotes
            items={data.items.filter(row => row.kind !== "INVITE" || !data.restricted.includes("INVITE"))} person={person} />}
          {frozen && !work.length && <p>Devredilecek açık iş yok. Ayrı ekranda işlem gerektiren kayıtlar varsa açık kalır.</p>}
          {frozen && !work.length && !confirm && (
            <button type="button" className={primary} disabled={busy} onClick={() => setConfirm("complete")}>Ayrılışı tamamla</button>
          )}
          {confirm && (
            <section className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
              <p className="break-words font-semibold">{person.label}</p>
              <p>{confirm === "complete" ? "Kart pasif olacak. Onaylar devredilmez ve bekleyen talepler iptal edilmez."
                : startOnly ? "Bu kişi için ayrılış kaydını oluşturmak istiyor musunuz?"
                : "Varsa bağlı hesabın giriş erişimi hemen kapatılacak. Bu pencereyi kapatmak erişimi geri açmaz."}</p>
              <div className="flex flex-wrap items-center gap-4">
                <button type="button" className={primary} onClick={confirm === "complete" ? complete : freeze}>
                  {confirm === "complete" ? "Ayrılışı onayla" : startOnly ? "Başlatmayı onayla" : "Erişimi kapatmayı onayla"}
                </button>
                <button type="button" className="py-2 font-medium" onClick={() => setConfirm(null)}>Vazgeç</button>
              </div>
            </section>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 px-4 py-3 sm:px-5">
          {(readOnly || !completed) && <button type="button" disabled={busy} className="inline-flex items-center gap-2 rounded-lg py-2 text-indigo-800 disabled:opacity-50"
            onClick={() => void refresh()}><RefreshCw size={15} aria-hidden />{readOnly ? "Yenile" : "Listeyi yenile"}</button>}
          <button type="button" className="ml-auto rounded-lg border border-stone-300 px-3 py-2 hover:bg-stone-50" disabled={!!pending}
            onClick={close}>{readOnly ? "Pencereyi kapat" : completed || passive ? "Bitti" : frozen ? "Daha sonra devam et" : "Pencereyi kapat"}</button>
        </footer>
      </div>
    </dialog>
  );
}
