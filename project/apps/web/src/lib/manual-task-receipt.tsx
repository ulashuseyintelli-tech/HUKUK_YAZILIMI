"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type Actor = { tenantId: string; id: string };
type Receipt = { attempt: string; caseId: string | null; review: boolean };
// "missing": the server answered 404 for this exact task id. "changed": the task exists but no longer matches the receipt.
type Outcome = { id: string; title: string; status: string } | "missing" | "changed" | undefined;

async function taskId(actor: Actor, r: Receipt) {
  const bytes = new TextEncoder().encode(JSON.stringify([
    "manual-task-v1", actor.tenantId, actor.id, r.caseId, r.attempt,
  ]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return "m" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function verify(actor: Actor, r: Receipt): Promise<Outcome> {
  if (!/^[a-f0-9-]{36}$/.test(r.attempt) || typeof r.review !== "boolean") return;
  const id = await taskId(actor, r);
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
  return { id, title: data.title as string, status: data.status as string };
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
  const [checked, setChecked] = useState<{ key: string; raw: string; id: string; title: string; status: string; opened: boolean }>();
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

  async function submit(caseId: string | undefined, review: boolean, post: (attempt: string, expectedTaskId: string) => Promise<{ id: string }>) {
    if (!actor || raw || entry.key !== key) return false;
    if (!navigator.locks || !crypto.randomUUID) throw new Error("Güvenli gönderim kullanılamıyor.");
    const r = { attempt: crypto.randomUUID(), caseId: caseId ?? null, review };
    const saved = JSON.stringify(r);
    own.current = saved;
    return navigator.locks.request(key, { ifAvailable: true }, async lock => {
      if (!lock) {
        setEntry({ key, slot: key, raw: "finished" });
        return false;
      }
      if (localStorage.getItem(pendingKey()) !== null) { sync(); return false; }
      const id = await taskId(actor, r);
      if (localStorage.getItem(pendingKey()) !== null) { sync(); return false; }
      localStorage.setItem(key, saved);
      try {
        const result = await post(r.attempt, id);
        if (result?.id !== id) { sync(); return false; }
      } catch (error) {
        const failure = error as { status?: number; body?: { code?: string } };
        const rejectedReview = failure?.status === 409 &&
          ["TASK_REVIEW_NOT_APPLICABLE", "TASK_REVIEW_NO_ELIGIBLE_REVIEWER"].includes(failure.body?.code ?? "");
        if (!rejectedReview && ![400, 403, 422].includes(failure?.status ?? 0)) {
          sync();
          return false;
        }
        if (localStorage.getItem(key) === saved) localStorage.removeItem(key);
        sync();
        throw error;
      }
      if (localStorage.getItem(key) === saved) localStorage.removeItem(key);
      sync();
      return own.current === saved;
    });
  }

  function show(outcome: Exclude<Outcome, undefined>, opened = false) {
    if (typeof outcome === "string") setExit({ key, raw, kind: outcome });
    else setChecked({ ...outcome, raw, key, opened });
  }

  // The only way out for a send that never created a task. It needs a user click after a 404, no send in
  // progress in another tab (same lock) and a second 404 right before the receipt is dropped. The draft stays open.
  async function release() {
    if (!actor || way !== "missing" || reading || !navigator.locks) return;
    setReading(true);
    setExit(undefined);
    try {
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock || localStorage.getItem(entry.slot) !== raw) return;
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
    if (!navigator.locks) return;
    await navigator.locks.request(key, async () => {
      if ((match || way === "changed") && localStorage.getItem(entry.slot) === raw) {
        localStorage.removeItem(entry.slot);
        if (own.current === raw && localStorage.getItem(pendingKey()) === null) onDone();
      }
      sync();
    });
  }

  const notice = !raw ? null : raw === "unavailable" ? <p role="alert">Güvenli gönderim kullanılamıyor.</p> :
    raw === "finished" ? <div role="status">Diğer sekmede işlem başlatıldı. Tekrar göndermeyin.
      <button type="button" onClick={finish}>Kapat</button></div> :
    match ? <div role="status">Görev kaydedildi. <a href={"#task-" + match.id} onClick={event => {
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
  return { blocked: !!raw || entry.key !== key, notice, submit };
}
