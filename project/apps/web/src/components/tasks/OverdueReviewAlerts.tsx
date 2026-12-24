"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api";

type ReviewAlert = { id: string; title: string; reviewSubmittedAt: string };

/**
 * Owner kararı 1-A — kontrolcüye uygulama içi uyarı (GET /tasks/review-alerts). Kimin hangi uyarıyı göreceğine sunucu karar
 * verir. Panel sayfası değiştikçe yeniden okunur; okunamazsa eski uyarı durur, sayfa engellenmez.
 */
export function OverdueReviewAlerts() {
  const pathname = usePathname();
  const [alerts, setAlerts] = useState<ReviewAlert[]>([]);

  useEffect(() => {
    let current = true;
    api.get<{ data?: ReviewAlert[] }>("/tasks/review-alerts").then(
      res => { if (current) setAlerts(Array.isArray(res?.data?.data) ? res.data.data : []); },
      () => undefined,
    );
    return () => { current = false; };
  }, [pathname]);

  if (!alerts.length) return null;
  return (
    <section role="status" data-testid="overdue-review-alerts" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-medium">Kontrolünüzü en az iki iş günüdür bekleyen {alerts.length} görev var.</p>
      <ul className="mt-1 max-h-40 space-y-1 overflow-auto">
        {alerts.map(alert => (
          <li key={alert.id}>
            <Link href={"/tasks?taskId=" + encodeURIComponent(alert.id)} className="underline">{alert.title}</Link>
            {" "}— kontrole gönderildi: {new Date(alert.reviewSubmittedAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}
          </li>
        ))}
      </ul>
    </section>
  );
}
