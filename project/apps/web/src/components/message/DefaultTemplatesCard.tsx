'use client';

import { useState } from 'react';
import { FileText } from 'lucide-react';
import { ActionError } from '@/components/ui/action-error';
import { toActionErrorMessage } from '@/lib/action-error';
import { api } from '@/lib/api';
import { useSubmitLock } from '@/lib/use-submit-lock';

type LoadResult = Awaited<ReturnType<typeof api.seedMessageTemplates>>;

const failureText = (error: unknown): string =>
  (error as { status?: number } | null)?.status === 403
    ? 'Şablon yükleme yetkiniz yok. Büro yöneticisine başvurun.'
    : toActionErrorMessage(error, 'Şablonlar yüklenemedi. Lütfen tekrar deneyin.');

/** F07 K17 — büroda eksik olan varsayılan ileti şablonlarını ekler; Büro Ayarları sayfasında kullanılır. */
export function DefaultTemplatesCard() {
  const { run, isMounted } = useSubmitLock();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<LoadResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => run(async () => {
    setLoading(true);
    setResult(null);
    setError(null);
    try {
      const loaded = await api.seedMessageTemplates();
      if (isMounted()) setResult(loaded);
    } catch (cause) {
      if (isMounted()) setError(failureText(cause));
    } finally {
      if (isMounted()) setLoading(false);
    }
  });

  return (
    <section aria-label="İleti şablonları" className="rounded-lg border-2 border-teal-300 bg-teal-50/30 p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-teal-800">
            <FileText className="h-4 w-4" aria-hidden />
            İleti şablonları
          </h3>
          <p className="mt-1 text-[12px] text-gray-600">
            Büroda eksik olan hazır şablonları ekler (masraf talebi, hatırlatma, ekstre bildirimi gibi). Mevcut şablonlarınız değişmez.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="shrink-0 rounded-md border border-teal-600 px-3.5 py-1.5 text-[13px] font-medium text-teal-700 hover:bg-teal-50 disabled:opacity-50"
        >
          {loading ? 'Yükleniyor...' : 'Eksik şablonları yükle'}
        </button>
      </div>
      <ActionError message={error} className="mt-3" />
      {result ? (
        <div role="status" className="mt-3 text-[12px] text-gray-800">
          <p>{result.message}</p>
          {result.added.length > 0 ? (
            <ul className="mt-1 list-disc pl-5">
              {result.added.map((template) => <li key={template.code}>{template.name}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
