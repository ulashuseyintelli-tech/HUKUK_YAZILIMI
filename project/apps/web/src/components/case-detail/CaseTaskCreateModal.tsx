"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { MANUAL_TASK_TIMEOUT_MS, useManualTaskReceipt } from "@/lib/manual-task-receipt";
import { useSubmitLock } from "@/lib/use-submit-lock";
import { staleLeaveConfirmation, TASK_LEAVE_QUESTION, taskLeaveConfirmation, taskSaveErrorMessage } from "@/lib/task-leave-confirmation";
import { toActionErrorMessage } from "@/lib/action-error";

/**
 * F03-B2 (OFP-02; owner kararı K2-a, 25.11.2026) — dosyadan gerçek görev oluşturma.
 *
 * Çağıran: cases/[id]/page.tsx → Operasyon Masası "Manuel Görev Ekle".
 * - Mevcut `POST /tasks` ucu kullanılır (yetki / kapsam kuralları sunucudadır); yeni uç YOK.
 * - Dosya bu pencerede SEÇİLMEZ: açık dosyanın kimliği gönderilir.
 * - Yetkili /users okuması seçim içindir. Atamanın uygunluğu kayıtta sunucuda doğrulanır.
 * - Her gönderim bir makbuz taşır (`useManualTaskReceipt`): sonucu bilinmeyen gönderim kendiliğinden yinelenmez.
 * - Atanan kişi dosyayı göremiyorsa sunucu yanıtı `assigneeWarning` taşır (Y-50): görev oluşmuştur, atama engellenmez;
 *   uyarı okunana kadar pencere açık kalır ve form kapanır (ikinci görev gönderilemez).
 * - Başarısız kayıtta pencere açık kalır, girilen değerler korunur ve hata GÖRÜNÜR olur; başarı yan etkisi çalışmaz.
 */
export interface CaseTaskCreateModalProps {
  caseId: string;
  /** Başlıkta gösterilecek dosya etiketi (ör. dosya numarası). */
  caseLabel?: string;
  onClose: () => void;
  /** Görev sunucuda oluştuktan SONRA çağrılır; çağıran listeyi yeniden okur. */
  onCreated: () => void;
}

const PRIORITIES: { value: string; label: string }[] = [
  { value: "LOW", label: "Düşük" },
  { value: "MEDIUM", label: "Orta" },
  { value: "HIGH", label: "Yüksek" },
  { value: "URGENT", label: "Acil" },
];

type AssigneeOptions = "loading" | "forbidden" | "failed" | { id: string; label: string }[];

export function CaseTaskCreateModal({ caseId, caseLabel, onClose, onCreated }: CaseTaskCreateModalProps) {
  const { user } = useAuth();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("MEDIUM");
  const [dueDate, setDueDate] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [assigneeBlind, setAssigneeBlind] = useState(false);

  const [assignees, setAssignees] = useState<AssigneeOptions>("loading");
  const [assigneeId, setAssigneeId] = useState("");
  const [reload, setReload] = useState(0);
  const { run, isMounted } = useSubmitLock();

  const reloadAssignees = () => {
    // Geçersiz teyit gösterildiği anda eski seçim de kalkmalı. Sonraki effect'i bekleme.
    setAssignees("loading");
    setAssigneeId("");
    setReload(value => value + 1);
  };

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await api.get<{ data: { id: string; name: string; surname: string; isActive: boolean }[] }>("/users");
        if (!active) return;
        const users = res?.data?.data;
        if (!Array.isArray(users)) throw new Error("MALFORMED_USERS_RESPONSE");
        const options = users.filter(u => u.isActive === true).map(u => {
          if (!u.id?.trim() || typeof u.name !== "string" || typeof u.surname !== "string") throw new Error("MALFORMED_USER");
          return { id: u.id, label: [u.name, u.surname].join(" ").trim() };
        });
        setAssignees(options.filter(option => option.label));
      } catch (e) {
        if (active) setAssignees((e as { status?: number })?.status === 403 ? "forbidden" : "failed");
      }
    };
    void load();
    return () => { active = false; };
  }, [reload]);

  const draft = useMemo(() => ({ title, description, priority, dueDate, assigneeId }), [title, description, priority, dueDate, assigneeId]);
  const receipt = useManualTaskReceipt(user, "case:" + caseId, () => { onCreated(); onClose(); }, draft);
  const trimmedTitle = title.trim();
  const saveVersion = useRef(0);
  useLayoutEffect(() => () => { ++saveVersion.current; }, [caseId, title, description, priority, dueDate, assigneeId]);

  const handleSave = () => run(async () => {
    if (!trimmedTitle || saving) return;
    const version = saveVersion.current;
    const current = () => version === saveVersion.current;
    let declined = false;
    let warned = false;
    setSaving(true);
    setError(null);
    try {
      const payload = {
        title: trimmedTitle,
        description: description.trim() || undefined,
        priority,
        dueDate: dueDate || undefined,
        caseId,
        ...(assigneeId ? { assigneeId } : {}),
      };
      const recorded = await receipt.submit(caseId, false, async (manualAttempt, expectedTaskId, renew) => {
        const input = { ...payload, manualAttempt, expectedTaskId };
        const send = async (body: object) => {
          const created = await api.createTask(body, AbortSignal.timeout(MANUAL_TASK_TIMEOUT_MS));
          warned = !!created?.assigneeWarning;
          return created;
        };
        try {
          return await send(input);
        } catch (error) {
          const confirmation = taskLeaveConfirmation(error, payload.assigneeId);
          if (!confirmation) throw error;
          declined = !current() || !window.confirm(TASK_LEAVE_QUESTION) || !current();
          if (declined) throw error;
          renew();
          return await send({ ...input, leaveConfirmation: confirmation });
        }
      });
      if (!recorded) return;
    } catch (e) {
      if (current() && !declined) {
        setError(taskSaveErrorMessage(e, "Görev oluşturulamadı."));
        if (staleLeaveConfirmation(e)) reloadAssignees();
      }
      return;
    } finally {
      if (isMounted()) setSaving(false);
    }
    if (!isMounted()) return;
    onCreated();
    if (warned) setAssigneeBlind(true);
    else onClose();
  });

  if (assigneeBlind) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Görev oluşturuldu">
        <div className="w-full max-w-lg space-y-4 rounded-xl bg-white px-6 py-4">
          <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
            Görev oluşturuldu. Bu kişi dosyayı göremiyor; görevi tamamlayamaz. Kişiyi dosyaya ekleyin ya da görevi başka birine atayın.
          </p>
          <div className="flex justify-end">
            <button type="button" onClick={onClose} className="rounded-lg bg-primary px-4 py-2 text-sm text-white hover:bg-primary/90">Tamam</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="case-task-create-title">
      <div className="flex max-h-full w-full max-w-lg flex-col rounded-xl bg-white">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 id="case-task-create-title" className="text-lg font-semibold">
            Manuel Görev Ekle{caseLabel ? ` — ${caseLabel}` : ""}
          </h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Kapat" className="text-gray-400 hover:text-gray-600">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <fieldset disabled={saving} className="min-w-0 space-y-4 overflow-y-auto px-6 py-4">
          <div>
            <label htmlFor="case-task-title" className="mb-1 block text-sm font-medium">Başlık *</label>
            <input
              id="case-task-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-lg border px-3 py-2"
              placeholder="Görev başlığı"
            />
          </div>
          <div>
            <label htmlFor="case-task-description" className="mb-1 block text-sm font-medium">Açıklama</label>
            <textarea
              id="case-task-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-lg border px-3 py-2"
              rows={3}
              placeholder="Görev açıklaması"
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="case-task-priority" className="mb-1 block text-sm font-medium">Öncelik</label>
              <select
                id="case-task-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="w-full rounded-lg border px-3 py-2"
              >
                {PRIORITIES.map((p) => (
                  <option key={p.value} value={p.value}>{p.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="case-task-due" className="mb-1 block text-sm font-medium">Bitiş Tarihi</label>
              <input
                id="case-task-due"
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="w-full rounded-lg border px-3 py-2"
              />
            </div>
          </div>
          <div className="space-y-1">
            {Array.isArray(assignees) && assignees.length > 0 && (
              <>
                <label htmlFor="case-task-assignee" className="block text-sm font-medium">Atanan kişi</label>
                <select
                  id="case-task-assignee"
                  className="w-full rounded-lg border px-3 py-2"
                  value={assigneeId}
                  disabled={saving}
                  onChange={e => setAssigneeId(e.target.value)}
                >
                  <option value="">Atanmamış</option>
                  {assignees.map(person => <option key={person.id} value={person.id}>{person.label}</option>)}
                </select>
                <p className="text-xs text-gray-500">Kişi seçmezseniz görev atanmadan açılır. Atama uygunluğu kayıtta denetlenir.</p>
              </>
            )}
            {Array.isArray(assignees) && !assignees.length && (
              <p role="status" className="text-xs text-gray-500">Listede etkin kişi yok. Görev atanmadan açılır.</p>
            )}
            {assignees === "loading" && (
              <p role="status" className="text-xs text-gray-500">Kişiler yükleniyor. Şimdi kaydederseniz görev atanmadan açılır.</p>
            )}
            {assignees === "forbidden" && (
              <p role="status" className="text-xs text-gray-500">Atanacak kişileri görme yetkiniz yok. Görev atanmadan açılır.</p>
            )}
            {assignees === "failed" && (
              <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                Kişiler yüklenemedi. Görevi atanmadan oluşturabilirsiniz.{" "}
                <button type="button" disabled={saving} className="font-medium underline" onClick={reloadAssignees}>
                  Kişileri yeniden yükle
                </button>
              </div>
            )}
          </div>
          {receipt.notice}
          {error && (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              {error} Görev oluşturulmadı.
            </p>
          )}
        </fieldset>

        <div className="flex justify-end gap-2 border-t px-6 py-4">
          <button type="button" onClick={onClose} disabled={saving} className="rounded-lg border px-4 py-2 text-sm hover:bg-gray-50">
            Vazgeç
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={!trimmedTitle || saving || receipt.blocked}
            className="rounded-lg bg-primary px-4 py-2 text-sm text-white hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "Kaydediliyor…" : "Görevi Oluştur"}
          </button>
        </div>
      </div>
    </div>
  );
}

interface CaseTaskCancelModalProps {
  taskId: string;
  title: string;
  onClose: () => void;
  onCancelled: () => void;
}

export function CaseTaskCancelModal({ taskId, title, onClose, onCancelled }: CaseTaskCancelModalProps) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { run, isMounted } = useSubmitLock();
  const trimmed = reason.trim();
  const valid = trimmed.length > 0 && trimmed.length <= 2000 && !trimmed.includes("\u0000");

  const cancel = () => run(async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.cancelTask(taskId, trimmed);
      if (!isMounted()) return;
      if (result?.task?.id !== taskId || result.task.status !== "CANCELLED" || !result.cancellationId) {
        setError("İptal sonucu doğrulanamadı. Yeniden işlem yapmadan önce görev listesini kontrol edin.");
        return;
      }
    } catch (e) {
      if (isMounted()) setError(toActionErrorMessage(e, "Görev iptali doğrulanamadı. Görev listesini kontrol edin."));
      return;
    } finally {
      if (isMounted()) setSaving(false);
    }
    onCancelled();
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="case-task-cancel-title">
      <div className="max-h-full w-full max-w-md overflow-auto rounded-xl bg-white">
        <h2 id="case-task-cancel-title" className="border-b px-6 py-4 text-lg font-semibold">Görevi iptal et</h2>
        <div className="space-y-3 px-6 py-4">
          <p className="break-words text-sm text-slate-700">{title}</p>
          <div>
            <label htmlFor="case-task-cancel-reason" className="mb-1 block text-sm font-medium">İptal gerekçesi</label>
            <textarea
              id="case-task-cancel-reason"
              aria-describedby="case-task-reason-help"
              className="w-full rounded-lg border px-3 py-2"
              rows={4}
              required
              value={reason}
              onChange={e => setReason(e.target.value)}
              disabled={saving}
            />
            <p id="case-task-reason-help" className={reason && !valid ? "text-xs text-red-700" : "text-xs text-slate-500"}>
              Gerekçe 1–2000 karakter olmalıdır. {trimmed.length}/2000
            </p>
          </div>
          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t px-6 py-4">
          <button type="button" disabled={saving} onClick={onClose} className="rounded-lg border px-4 py-2 text-sm hover:bg-gray-50">Vazgeç</button>
          <button
            type="button"
            disabled={!valid || saving}
            onClick={cancel}
            className="rounded-lg bg-red-700 px-4 py-2 text-sm text-white hover:bg-red-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? "İptal ediliyor…" : "Görevi iptal et"}
          </button>
        </div>
      </div>
    </div>
  );
}
