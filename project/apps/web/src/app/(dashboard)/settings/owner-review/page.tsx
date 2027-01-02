"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useSubmitLock } from "@/lib/use-submit-lock";

type State = "PENDING" | "CONFIRMED" | "REJECTED" | "STALE";
type Group = "CALENDAR" | "ADDRESS" | "JUDGMENT";
interface ReviewItem {
  group: Group;
  subject: string;
  contentHash: string;
  state: State;
  content: { title: string; effect: string; lines: { label: string; value: string }[]; warnings: string[]; sources: string[] };
  decision: { decision: "CONFIRMED" | "REJECTED"; note: string | null; decidedAt: string; decidedBy: string | null } | null;
}
interface Review { canDecide: boolean; blockedReason: string | null; items: ReviewItem[] }

const PATH = "/owner-confirmations";
const GROUPS: { group: Group; title: string; text: string }[] = [
  { group: "CALENDAR", title: "Tatil takvimi", text: "Takvimi yalnız yetkili sahip onaylar. Büro takviminde gün değişirse onay düşer ve yeniden sorulur." },
  { group: "ADDRESS", title: "Kurum yanıtları tablosu (1. ve 29. satır)", text: "Hukukçu incelemesi. Teyit kaydedilene dek bu yanıtlar kendiliğinden karar üretmez." },
  { group: "JUDGMENT", title: "İlamlı takip belgesinin zorunlu alanları", text: "Hukukçu incelemesi. Belge türüne göre bugün istenen alanlar aşağıdadır." },
];
const STATES: Record<State, [string, string]> = {
  PENDING: ["Karar bekliyor", "bg-amber-50 text-amber-900"],
  CONFIRMED: ["Teyit edildi", "bg-emerald-50 text-emerald-800"],
  REJECTED: ["Teyit edilmedi", "bg-red-50 text-red-800"],
  STALE: ["İçerik değişti, yeniden karar bekliyor", "bg-amber-50 text-amber-900"],
};
const when = new Intl.DateTimeFormat("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" });
const messageOf = (error: unknown) => (error instanceof Error && error.message) || "İşlem tamamlanamadı.";

/** Owner talimatı 31.12.2026, S35-A ve S36: takvim onayı ile hukukçu incelemesi. Hiçbir konu önceden teyitli gösterilmez. */
export default function OwnerReviewPage() {
  const { user, loading } = useAuth();
  if (loading) return <p role="status">Yükleniyor…</p>;
  if (!user?.tenantId || !user.id) return <p role="alert">Yetkiniz yok</p>;
  return <OwnerReview key={`${user.tenantId}:${user.id}`} />;
}

function OwnerReview() {
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setReview((await api.get<Review>(PATH)).data);
      setError("");
    } catch (cause) {
      setError(messageOf(cause));
    }
  }, []);
  useEffect(() => void load(), [load]);

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4">
      <header>
        <h1 className="text-xl font-semibold">Takvim onayı ve hukukçu incelemesi</h1>
        <p className="mt-1 text-sm text-slate-600">Kararınız aşağıda gördüğünüz içeriğe bağlıdır; içerik sonradan değişirse yeniden sorulur. Önceki kararlar silinmez.</p>
      </header>
      {error && (
        <div role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          {error} <button type="button" onClick={() => void load()} className="ml-2 underline">Yeniden dene</button>
        </div>
      )}
      {!review && !error && <p role="status">Yükleniyor…</p>}
      {review?.blockedReason && <p role="note" className="rounded border border-slate-200 bg-slate-50 p-3 text-sm">{review.blockedReason} İçeriği okuyabilirsiniz.</p>}
      {review && GROUPS.map(({ group, title, text }) => (
        <section key={group} className="space-y-3">
          <h2 className="text-lg font-medium">{title}</h2>
          <p className="text-sm text-slate-600">{text}</p>
          {review.items.filter((item) => item.group === group).map((item) => (
            <ReviewCard key={`${item.subject}:${item.contentHash}`} item={item} canDecide={review.canDecide} onSaved={setReview} onStale={load} />
          ))}
        </section>
      ))}
    </div>
  );
}

function ReviewCard({ item, canDecide, onSaved, onStale }: { item: ReviewItem; canDecide: boolean; onSaved: (review: Review) => void; onStale: () => Promise<void> }) {
  const { run } = useSubmitLock();
  const [isSubmitting, setSubmitting] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const { content, decision } = item;
  const [stateLabel, stateColor] = STATES[item.state];

  const decide = (choice: "CONFIRMED" | "REJECTED") => run(async () => {
    if (choice === "REJECTED" && !note.trim()) return setError("Teyit etmiyorsanız neyin değişmesi gerektiğini yazın.");
    setError("");
    setSubmitting(true);
    try {
      const { data } = await api.post<Review>(PATH, { subject: item.subject, contentHash: item.contentHash, decision: choice, note: note.trim() || undefined });
      setNote("");
      onSaved(data);
    } catch (cause) {
      setError(messageOf(cause));
      if ((cause as { status?: number } | null)?.status === 409) await onStale();
    } finally {
      setSubmitting(false);
    }
  });

  return (
    <details className="rounded-lg border border-slate-200 bg-white p-3" data-testid={`review-${item.subject}`}>
      <summary className="cursor-pointer text-sm font-medium">
        {content.title} <span className={`ml-2 rounded px-2 py-0.5 text-xs ${stateColor}`}>{stateLabel}</span>
      </summary>
      <div className="mt-3 space-y-3 text-sm">
        <p>{content.effect}</p>
        {content.lines.length ? (
          <dl className="divide-y divide-slate-100 rounded border border-slate-100">
            {content.lines.map(({ label, value }) => (
              <div key={`${label}:${value}`} className="grid gap-1 px-2 py-1 sm:grid-cols-[14rem_1fr]"><dt className="text-slate-600">{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        ) : <p className="text-slate-600">Bu yıl için kayıtlı gün yok.</p>}
        {content.warnings.length > 0 && <ul className="list-disc space-y-1 rounded bg-amber-50 py-2 pl-6 pr-2 text-amber-900">{content.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
        <p className="text-xs text-slate-500">Kaynak: {content.sources.join("; ")}</p>
        {decision && (
          <p className="text-xs">
            Son karar: {decision.decision === "CONFIRMED" ? "teyit edildi" : "teyit edilmedi"}, {decision.decidedBy ?? "adı okunamayan kullanıcı"}, {when.format(new Date(decision.decidedAt))}.
            {decision.note && ` Not: ${decision.note}`}
          </p>
        )}
        {canDecide && (
          <div className="space-y-2 border-t border-slate-100 pt-3">
            <label className="block text-xs font-medium text-slate-700">
              Not (teyit etmiyorsanız zorunlu)
              <textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={2} disabled={isSubmitting} className="mt-1 w-full rounded border border-slate-300 px-2 py-1 text-sm font-normal" />
            </label>
            {error && <p role="alert" className="text-red-700">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={isSubmitting} onClick={() => void decide("CONFIRMED")} className="rounded bg-emerald-700 px-3 py-1.5 text-white disabled:opacity-50">
                {item.group === "CALENDAR" ? "İnceledim, onaylıyorum" : "İnceledim, teyit ediyorum"}
              </button>
              <button type="button" disabled={isSubmitting} onClick={() => void decide("REJECTED")} className="rounded border border-red-300 px-3 py-1.5 text-red-800 disabled:opacity-50">
                {item.group === "CALENDAR" ? "Onaylamıyorum" : "Teyit etmiyorum"}
              </button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
