"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { sha256Hex } from "@/lib/expense-payment-attempt";
import { createIdempotencyKey } from "@/lib/idempotency-key";

type Actor = { tenantId: string; id: string };
type Receipt = { attempt: string; caseId: string | null; review: boolean; sentAt?: number };
type Post = (attempt: string, expectedTaskId: string, renew: () => void) => Promise<{ id: string }>;
// "missing": the server answered 404 for this exact task id. "changed": the task exists but no longer matches the receipt.
type SavedTask = { id: string; title: string; status: string; warning?: string };
type Outcome = SavedTask | "missing" | "changed" | undefined;

/** Tek gönderimin en uzun bekleme süresi. */
export const MANUAL_TASK_TIMEOUT_MS = 10_000;
// Kilit yokken başka sekmenin süren gönderimi görülemez; makbuz bu süre dolmadan bırakılmaz.
const UNLOCKED_SEND_WINDOW_MS = 15_000;

// crypto.subtle ve navigator.locks düz http adresinde yoktur; özet ve kimlik bu yüzden onlarsız üretilir.
function taskId(actor: Actor, r: Receipt) {
  return "m" + sha256Hex(JSON.stringify(["manual-task-v1", actor.tenantId, actor.id, r.caseId, r.attempt]));
}

/** Sekmeler arası kilit. Tarayıcı kilidi yoksa makbuz denetimiyle sürülür; son güvence sunucudaki tekil görev kimliğidir. */
function exclusive<T>(key: string, run: (lock: object | null) => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request(key, { ifAvailable: true }, run) as Promise<T> : run({});
}

/** Sunucu bu gönderimi kesin olarak yazmadı. 401 ve 404 kesin sayılmaz; kullanıcı sonucu ayrıca denetler. */
function rejected(error: unknown) {
  const failure = error as { status?: number; body?: { code?: string; message?: string } } | null;
  if ([400, 403, 422].includes(failure?.status ?? 0)) return true;
  // Sunucu yazılmış denemeyi her durumda bu kodla bildirir; öteki 409 yanıtlarında işlem geri alınmıştır.
  return failure?.status === 409 && !!(failure.body?.code || failure.body?.message) &&
    failure.body.code !== "TASK_MANUAL_ATTEMPT_RECORDED";
}

async function verify(actor: Actor, r: Receipt): Promise<Outcome> {
  if (!/^[a-f0-9-]{36}$/.test(r.attempt) || typeof r.review !== "boolean") return;
  const id = taskId(actor, r);
  const signal = AbortSignal.timeout(10_000);
  let data;
  try { ({ data } = await api.get("/tasks/" + id, { signal })); }
  catch (error) {
    if ((error as { status?: number })?.status === 404) return "missing";
    throw error;
  }
  if (data?.id !== id || data.tenantId !== actor.tenantId || data.createdById !== actor.id) return;
  return await matches(actor, r, id, data, signal) ?? "changed";
}

async function matches(actor: Actor, r: Receipt, id: string, data: any, signal: AbortSignal) {
  if (typeof data?.title !== "string" || !data.title.trim() || data?.id !== id || data.tenantId !== actor.tenantId || data.createdById !== actor.id ||
    data.caseId !== r.caseId || (r.caseId !== null && data.case?.id !== r.caseId)) return;
  const rows = [];
  let total = -1;
  for (let page = 1; ; page++) {
    const body = await api.getTaskHistory(id, page, signal);
    const meta = body?.meta;
    if (page === 1) total = meta?.total;
    if (!Number.isSafeInteger(total) || total < 1 || meta?.total !== total ||
      meta.page !== page || meta.limit !== 20 || meta.totalPages !== Math.ceil(total / 20) ||
      meta.coverage?.creationRecorded !== true || !Array.isArray(body.data) ||
      body.data.length !== Math.min(20, total - rows.length)) return;
    rows.push(...body.data);
    if (rows.length === total) break;
  }
  const created = rows.filter(x => x.eventType === "CREATED");
  if (rows.some(x => !x.id) || new Set(rows.map(x => x.id)).size !== total ||
    created.length !== 1 || !created[0].correlationId?.trim()) return;
  if (created[0].fromValue !== null || !created[0].toValue || data.reviewRequired !== r.review ||
    (rows.length === (r.review ? 2 : 1) && created[0].toValue !== data.status)) return;
  const group = rows.filter(x => x.correlationId === created[0].correlationId);
  if (!group.every(x => x.kind === "HISTORY" && x.actorType === "USER" &&
    x.actorUserId === actor.id && x.authoritySource === "CREATOR")) return;
  if (group.length !== (r.review ? 2 : 1) || (r.review && !group.some(x =>
    x.eventType === "REVIEW_REQUIREMENT_SET" && x.fromValue === "false" && x.toValue === "true"))) return;
  if (typeof data.status !== "string" || !data.status) return;
  // Y-80: gönderim yanıtı kaybolduysa sunucunun atama uyarısı bu okumadan aynen gösterilir.
  const warning = data.assigneeWarning?.message;
  return { id, title: data.title as string, status: data.status as string, ...(typeof warning === "string" && warning ? { warning } : {}) };
}

// Only an opaque receipt is shared. Neither form contents nor credentials are stored.
export function useManualTaskReceipt(actor: Actor | null, surface: string, onDone: () => void, draft: object | null) {
  // Reuse the original list slot across surfaces and keep prior case receipts in place.
  const scope = ["pending-task", actor?.tenantId, actor?.id];
  const key = JSON.stringify([...scope, "list"]);
  // Ownership is local to this mounted, unchanged draft and never restored from storage.
  const own = useRef<string | null>(null);
  useLayoutEffect(() => () => { own.current = null; }, [key, surface, draft]);
  const casePrefix = JSON.stringify([...scope, "case:"]).slice(0, -2);
  const pendingKey = useCallback(() => {
    if (localStorage.getItem(key) !== null) return key;
    for (let i = 0; i < localStorage.length; i++) {
      const candidate = localStorage.key(i);
      if (candidate?.startsWith(casePrefix)) return candidate;
    }
    return key;
  }, [key, casePrefix]);
  const [entry, setEntry] = useState({ key: "", slot: "", raw: "" });
  const [checked, setChecked] = useState<SavedTask & { key: string; raw: string; opened: boolean }>();
  const [exit, setExit] = useState<{ key: string; raw: string; kind: "missing" | "changed" }>();
  const [reading, setReading] = useState(false);
  const raw = entry.key === key ? entry.raw : "";
  const match = checked?.key === key && checked.raw === raw ? checked : undefined;
  const way = exit?.key === key && exit.raw === raw ? exit.kind : undefined;
  const sync = useCallback(() => {
    try {
      const slot = pendingKey();
      setEntry({ key, slot, raw: localStorage.getItem(slot) ?? "" });
    }
    catch { setEntry({ key, slot: key, raw: "unavailable" }); }
  }, [key, pendingKey]);
  useEffect(() => {
    sync();
    function changed(e: StorageEvent) {
      if (e.key !== key && e.key !== null && !e.key.startsWith(casePrefix)) return;
      if (e.newValue) sync();
      else setEntry({ key, slot: key, raw: "finished" });
    }
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key, casePrefix, sync]);

  /** `true`: görev kaydedildi. `false`: gönderilmedi ya da sonuç belirsiz; neden `notice` alanındadır. Kesin ret fırlatılır. */
  async function submit(caseId: string | undefined, review: boolean, post: Post) {
    if (!actor || raw || entry.key !== key) return false;
    const r: Receipt = { attempt: createIdempotencyKey(), caseId: caseId ?? null, review };
    let saved = "";
    // `sentAt` yalnız istek sürerken durur; yanıt ya da hata gelince kalkar.
    function store(sending: boolean) {
      const next = JSON.stringify(sending ? { ...r, sentAt: Date.now() } : r);
      localStorage.setItem(key, next);
      if (!saved || own.current === saved) own.current = next;
      saved = next;
    }
    // Aynı denemenin izin teyidiyle ikinci gönderimi. Makbuz bu arada bırakıldıysa istek çıkmaz.
    function renew() {
      if (localStorage.getItem(key) === saved) return store(true);
      const message = "Gönderim başka sekmede bırakıldı. Görevi yeniden kaydedin.";
      throw Object.assign(new Error(message), { status: 409, body: { message } });
    }
    function settle() {
      if (localStorage.getItem(key) === saved) store(false);
      sync();
    }
    return exclusive(key, async lock => {
      if (!lock) {
        setEntry({ key, slot: key, raw: "finished" });
        return false;
      }
      try {
        if (localStorage.getItem(pendingKey()) !== null) { sync(); return false; }
        store(true);
      } catch {
        setEntry({ key, slot: key, raw: "unavailable" });
        return false;
      }
      const id = taskId(actor, r);
      try {
        const result = await post(r.attempt, id, renew);
        if (result?.id !== id) { settle(); return false; }
      } catch (error) {
        if (!rejected(error)) {
          settle();
          return false;
        }
        if (localStorage.getItem(key) === saved) localStorage.removeItem(key);
        sync();
        throw error;
      }
      if (localStorage.getItem(key) === saved) localStorage.removeItem(key);
      sync();
      return true;
    });
  }

  function show(outcome: Exclude<Outcome, undefined>, opened = false) {
    if (typeof outcome === "string") setExit({ key, raw, kind: outcome });
    else setChecked({ ...outcome, raw, key, opened });
  }

  // The only way out for a send that never created a task. It needs a user click after a 404, no send in
  // progress in another tab (same lock) and a second 404 right before the receipt is dropped. The draft stays open.
  async function release() {
    if (!actor || way !== "missing" || reading) return;
    setReading(true);
    setExit(undefined);
    try {
      await exclusive(key, async lock => {
        if (!lock || localStorage.getItem(entry.slot) !== raw) return;
        const age = Date.now() - ((JSON.parse(raw) as Receipt).sentAt ?? 0);
        if (!navigator.locks && age >= 0 && age < UNLOCKED_SEND_WINDOW_MS) return;
        const outcome = await verify(actor, JSON.parse(raw));
        if (localStorage.getItem(entry.slot) !== raw) return;
        if (outcome === "missing") localStorage.removeItem(entry.slot);
        else if (outcome) show(outcome);
      });
    } catch { /* Keep the receipt when the second read is inconclusive. */ }
    finally { setReading(false); sync(); }
  }

  async function check(opened = false) {
    if (!actor || !raw || reading) return;
    setReading(true);
    setChecked(undefined);
    setExit(undefined);
    try {
      const receipt = JSON.parse(raw);
      if (surface !== "list" && surface !== "case:" + receipt.caseId) return;
      const task = await verify(actor, receipt);
      if (task && localStorage.getItem(entry.slot) === raw) show(task, opened);
    } catch { /* Keep the receipt on denied, expired or incomplete reads. */ }
    finally { setReading(false); }
  }

  async function finish() {
    const close = async () => {
      if ((match || way === "changed") && localStorage.getItem(entry.slot) === raw) {
        localStorage.removeItem(entry.slot);
        if (own.current === raw && localStorage.getItem(pendingKey()) === null) onDone();
      }
      sync();
    };
    if (navigator.locks) await navigator.locks.request(key, close);
    else await close();
  }

  const notice = !raw ? null : raw === "unavailable" ? <p role="alert">Güvenli gönderim kullanılamıyor.</p> :
    raw === "finished" ? <div role="status">Diğer sekmede işlem başlatıldı. Tekrar göndermeyin.
      <button type="button" onClick={finish}>Kapat</button></div> :
    match ? <div role="status">Görev kaydedildi. {match.warning && <strong>{match.warning} </strong>}<a href={"#task-" + match.id} onClick={event => {
        event.preventDefault();
        void check(true);
      }}>Göreve git</a>
      {match.opened && <section id={"task-" + match.id} aria-label="Görev ayrıntısı">
        <h3>{match.title}</h3><p>Durum: {match.status}</p>
      </section>}
      <button type="button" onClick={finish}>Tamam</button>
    </div> : way === "changed" ? <div role="status">Görev kayıtlı, ancak sonradan değişmiş. Tekrar göndermeyin; güncel hâlini görev listesinden açın.
      <button type="button" onClick={finish}>Tamam</button>
    </div> : way === "missing" ? <div role="alert">Görev kaydı bulunamadı. Önce görev listesine bakın. Görev listede yoksa gönderimi bırakıp yeniden kaydedebilirsiniz.
      <button type="button" disabled={reading} onClick={() => void check()}>Sonucu kontrol et</button>
      <button type="button" disabled={reading} onClick={() => void release()}>Gönderimi bırak</button>
    </div> : <div role="alert">Sonuç henüz doğrulanamadı. Tekrar göndermeyin. Başka dosyadaki işlemi görev listesinden kontrol edin.
      <button type="button" disabled={reading} onClick={() => void check()}>Sonucu kontrol et</button>
    </div>;
  return {
    blocked: !actor || !!raw || entry.key !== key,
    notice: notice && <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 [&_a]:underline [&_button]:ml-2 [&_button]:font-medium [&_button]:underline">{notice}</div>,
    submit,
  };
}
