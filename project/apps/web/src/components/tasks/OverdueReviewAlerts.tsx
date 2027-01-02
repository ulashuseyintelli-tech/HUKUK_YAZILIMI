"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api";
import { TASK_WRITE_EVENT } from "@/lib/task-write-event";

type ReviewAlert = { id: string; title: string; reviewSubmittedAt: string; decisionNotice?: string };
type LimitationAlert = { id: string; title: string; createdAt: string; mine: boolean };
type ServiceDateAlert = { id: string; title: string; text: string };
type AlertMeta = { calendarMissingYears?: number[]; calendarUnapprovedYears?: number[]; calendarUnreadable?: boolean; halfDay?: boolean };

/** R06 / S28: sürenin hangi eksik bilgiyle hesaplandığı; uyarı yine gösterilir. */
function calendarNotes(meta: AlertMeta): string[] {
  const notes: string[] = [];
  if (meta.calendarUnreadable) notes.push("Tatil takvimi okunamadı; süre yalnız hafta sonu ve tarihi sabit resmî tatillerle hesaplandı.");
  else if (meta.calendarMissingYears?.length) {
    notes.push(`Tatil takvimi eksik: ${meta.calendarMissingYears.join(", ")} yılının dinî bayram günleri tam girilmemiş. Uyarı bayram yüzünden erken çıkmış olabilir.`);
  }
  if (!meta.calendarUnreadable && meta.calendarUnapprovedYears?.length) {
    notes.push(`Büronun ${meta.calendarUnapprovedYears.join(", ")} tatil takvimi henüz onaylanmadı; eklediği tatiller iş günü sayıldı, uyarı erken çıkmış olabilir.`);
  }
  if (meta.halfDay) notes.push("Aralıkta arife ya da 28 Ekim var; yarım iş günü sayıldı. Kalan yarım gün bir güne tamamlanır, bu yüzden uyarı erken çıkabilir.");
  return notes;
}

/** Süreyi sunucu her okumada hesaplar; açık sayfa bu aralıkla yeniden okur. */
const REFRESH_MS = 5 * 60_000;
/** Sekmeye / pencereye dönüş, son okumadan bu kadar geçmediyse yeni okuma başlatmaz. */
const RETURN_MIN_GAP_MS = 60_000;

/**
 * Owner kararı 1-A — kontrolcüye uygulama içi uyarı (GET /tasks/review-alerts). Kimin hangi uyarıyı göreceğine sunucu karar
 * verir. Sayfa değişince, bu sekmede bir görev yazımı bitince (kontrol kararı, işaret, iptal, durum) ve görünür sayfada
 * aralıklı yeniden okunur. Aynı anda tek okuma sürer; bu sırada gelen istekler tek ek okumada birleşir. Okunamazsa eski
 * uyarı durur, sayfa engellenmez.
 */
export function OverdueReviewAlerts() {
  const pathname = usePathname();
  const [alerts, setAlerts] = useState<ReviewAlert[]>([]);
  const [limitation, setLimitation] = useState<LimitationAlert[]>([]);
  const [serviceDate, setServiceDate] = useState<ServiceDateAlert[]>([]);
  const [notes, setNotes] = useState<string[]>([]);

  useEffect(() => {
    let current = true;
    let reading = false;
    let again = false;
    let lastReadAt = 0;
    const read = async () => {
      again = true;
      if (reading) return;
      reading = true;
      while (current && again) {
        again = false;
        lastReadAt = Date.now();
        try {
          const res = await api.get<{ data?: ReviewAlert[]; limitation?: LimitationAlert[]; serviceDate?: ServiceDateAlert[]; meta?: AlertMeta }>("/tasks/review-alerts");
          // Okuma sürerken yazım olduysa yanıt yazımdan önceye ait olabilir; ek okuma beklenir.
          if (current && !again) {
            setAlerts(Array.isArray(res?.data?.data) ? res.data.data : []);
            setLimitation(Array.isArray(res?.data?.limitation) ? res.data.limitation : []);
            setServiceDate(Array.isArray(res?.data?.serviceDate) ? res.data.serviceDate : []);
            setNotes(calendarNotes(res?.data?.meta ?? {}));
          }
        } catch {
          // Eski uyarı durur; sonraki okuma yeniden dener.
        }
      }
      reading = false;
    };
    const onWrite = () => void read();
    const onReturn = () => {
      if (!document.hidden && Date.now() - lastReadAt >= RETURN_MIN_GAP_MS) void read();
    };
    const timer = setInterval(() => { if (!document.hidden) void read(); }, REFRESH_MS);
    window.addEventListener(TASK_WRITE_EVENT, onWrite);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    void read();
    return () => {
      current = false;
      clearInterval(timer);
      window.removeEventListener(TASK_WRITE_EVENT, onWrite);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [pathname]);

  return (
    <>
      <LimitationAlerts alerts={limitation} />
      <ServiceDateAlerts alerts={serviceDate} />
      <ReviewAlerts alerts={alerts} notes={notes} />
    </>
  );
}

/** Owner kararı 27.12.2026, soru 30: üç iş gündür aksiyon / karar kaydı girilmemiş zamanaşımı görevleri; atanana ve yöneticiye. */
function LimitationAlerts({ alerts }: { alerts: LimitationAlert[] }) {
  if (!alerts.length) return null;
  return (
    <section role="status" data-testid="overdue-limitation-alerts" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <p className="font-medium">En az üç iş gündür aksiyon ya da avukat kararı kaydı girilmemiş {alerts.length} zamanaşımı görevi var.</p>
      <ul className="mt-1 max-h-40 space-y-1 overflow-auto">
        {alerts.map(alert => (
          <li key={alert.id}>
            <Link href={"/tasks?taskId=" + encodeURIComponent(alert.id)} className="underline">{alert.title}</Link>
            {" "}— açıldı: {new Date(alert.createdAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}{alert.mine ? "" : " (yönetici olarak görüyorsunuz)"}
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs">Kayıt dosya sayfasındaki &quot;Zamanaşımı uyarıları&quot; bölümünden girilir; &quot;gördüm&quot; demek yetmez.</p>
    </section>
  );
}

/** S35-A: tebliğ günü düzeltildi, atanan kişinin görevinin vadesi değişmedi. */
function ServiceDateAlerts({ alerts }: { alerts: ServiceDateAlert[] }) {
  if (!alerts.length) return null;
  return (
    <section role="status" data-testid="service-date-alerts" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-medium">Tebliğ günü değişen {alerts.length} görevinizin vadesini kontrol edin.</p>
      <ul className="mt-1 max-h-40 space-y-1 overflow-auto">
        {alerts.map(alert => (
          <li key={alert.id}>
            <Link href={"/tasks?taskId=" + encodeURIComponent(alert.id)} className="underline">{alert.title}</Link>
            <p className="text-xs">{alert.text}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ReviewAlerts({ alerts, notes }: { alerts: ReviewAlert[]; notes: string[] }) {
  if (!alerts.length) return null;
  return (
    <section role="status" data-testid="overdue-review-alerts" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-medium">Kontrolünüzü en az iki iş günüdür bekleyen {alerts.length} görev var.</p>
      <ul className="mt-1 max-h-40 space-y-1 overflow-auto">
        {alerts.map(alert => (
          <li key={alert.id}>
            <Link href={"/tasks?taskId=" + encodeURIComponent(alert.id)} className="underline">{alert.title}</Link>
            {" "}— kontrole gönderildi: {new Date(alert.reviewSubmittedAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}
            {alert.decisionNotice ? <p className="text-xs">{alert.decisionNotice}</p> : null}
          </li>
        ))}
      </ul>
      {notes.map(note => <p key={note} className="mt-1 text-xs">{note}</p>)}
    </section>
  );
}
