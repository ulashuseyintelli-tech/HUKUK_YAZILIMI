"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { toActionErrorMessage } from "@/lib/action-error";
import { ClientFinanceScopeNote } from "@/components/scope/ClientFinanceScopeNote";
import { DISTRIBUTION_NO_APPROVER_TITLE, DISTRIBUTION_REQUESTER_UNPROVEN_TEXT, DISTRIBUTION_SECOND_APPROVER_MISSING_TEXT, type PendingDistributionItem, type PendingDistributionPage } from "@/lib/expense-distribution-decision";
import { relativeTime } from "@/lib/relative-time";

const money = (item: PendingDistributionItem) =>
  `${Number(item.totalAmount).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${item.currency}`;

/** Yetki ve bağımsızlık sunucunun `canDecide` alanındadır; ekran rol ya da kimlik karşılaştırmaz. Alan yoksa bir şey söylenmez. */
function decisionText(item: PendingDistributionItem): string | null {
  if (item.canDecide === true) return "Kararınızı bekliyor";
  if (item.secondFinanceApproverMissing === true) return DISTRIBUTION_SECOND_APPROVER_MISSING_TEXT;
  if (item.requesterIdentityUnproven === true) return DISTRIBUTION_REQUESTER_UNPROVEN_TEXT;
  if (item.independentApproverCount === 0) return DISTRIBUTION_NO_APPROVER_TITLE;
  return item.canDecide === false ? "Başka bir onaycının kararını bekliyor" : null;
}

/**
 * FINAL R03 F06R03-S9-172 — onay kutusunda, kullanıcının görebildiği dosyalarda dağıtım kararı bekleyen masraflar (salt okuma).
 * Sayı ve satırlar sunucuda aynı süzgeçten gelir. Karar burada verilmez; satır masrafın dosyasına götürür.
 */
export function PendingDistributionDecisions({ refresh = 0 }: { refresh?: number }) {
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<PendingDistributionPage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setError(null);
    api.getPendingDistributionDecisions(page)
      .then((next) => {
        if (!current) return;
        const last = Math.max(1, Math.ceil(next.total / next.limit));
        // Son sayfadaki kararlar verildiyse sayfa artık yoktur; var olan son sayfaya dönülür.
        if (page > last) setPage(last);
        else setData(next);
      })
      .catch((e) => {
        if (!current) return;
        setData(null);
        setError(toActionErrorMessage(e, "Dağıtım kararı bekleyen masraflar yüklenemedi"));
      });
    return () => { current = false; };
  }, [page, attempt, refresh]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  return (
    <section aria-labelledby="pending-distribution-title" className="mt-6">
      <h2 id="pending-distribution-title" className="text-lg font-semibold">
        Masraf dağıtım kararı bekleyenler{data ? ` (${data.total})` : ""}
      </h2>
      <p className="text-sm text-gray-600">Görebildiğiniz dosyalardaki masraflar. Karar masrafın dosyasında verilir.</p>
      <ClientFinanceScopeNote className="mb-3" />
      <div className="bg-white rounded-lg border">
        {error ? (
          <div className="p-6 text-center">
            <p role="alert" className="text-red-600">{error}</p>
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="mt-3 rounded-lg border px-3 py-2 text-sm">Yeniden dene</button>
          </div>
        ) : !data ? (
          <div className="p-6 text-center text-gray-500">Yükleniyor...</div>
        ) : data.items.length === 0 ? (
          <div className="p-6 text-center text-gray-500">Dağıtım kararı bekleyen masraf yok</div>
        ) : (
          <ul className="divide-y">
            {data.items.map((item) => {
              const status = decisionText(item);
              return (
                <li key={item.id}>
                  <Link href={`/cases/${item.caseId}`} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 p-4 hover:bg-gray-50">
                    <span className="min-w-0">
                      <span className="block font-medium">{item.executionFileNumber || item.fileNumber || "Dosya numarası yok"}</span>
                      <span className="block text-sm text-gray-500">{item.clientName || "Müvekkil adı yok"}</span>
                      {status && <span className="block text-sm text-gray-700">{status}</span>}
                    </span>
                    <span className="text-right">
                      <span className="block font-medium tabular-nums">{money(item)}</span>
                      <span className="block text-xs text-gray-500" title={new Date(item.createdAt).toLocaleString("tr-TR")}>
                        Oluşturuldu {relativeTime(item.createdAt)}
                      </span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {data && pages > 1 && (
        <nav aria-label="Bekleyen dağıtım kararı sayfaları" className="mt-3 flex items-center gap-3 text-sm">
          <button type="button" disabled={page <= 1} onClick={() => setPage((n) => n - 1)} className="rounded-lg border px-3 py-2 disabled:opacity-50">Önceki</button>
          <span>Sayfa {page} / {pages}</span>
          <button type="button" disabled={page >= pages} onClick={() => setPage((n) => n + 1)} className="rounded-lg border px-3 py-2 disabled:opacity-50">Sonraki</button>
        </nav>
      )}
    </section>
  );
}
