'use client';

import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Spinner } from '@hukuk/ui';
import { toActionError } from '@/lib/action-error';
import { caseReceiptsApi, type CaseReceipt, type CaseReceipts } from '@/lib/api/case-receipts';
import { downloadVerified } from '@/lib/verified-download';
import { actionRefusalText, readRefusalText } from './read-refusal';

const TYPES = ['application/pdf', 'image/jpeg', 'image/png'];
const MAX_BYTES = 10 * 1024 * 1024;
const field = 'w-full border rounded px-3 py-2 text-sm';
const label = 'block text-xs font-medium text-gray-600 mb-1';
const dateTime = (value: string) => new Date(value).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const size = (bytes: number | null) => (bytes === null ? '' : bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toLocaleString('tr-TR', { maximumFractionDigits: 1 })} MB`);

/**
 * Büronun dosyaya YALNIZ dekont yüklediği dar ekran (owner kararı 27.12.2026, soru 8-A). Dekont para kaydı oluşturmaz; avans hareketinin
 * müvekkilini belirleme / düzeltme ve ödeme düzeltmesinde dayanak seçilir. Liste sayfadaki müvekkile dardır; bütün dekontları yalnız
 * sunucunun izin verdiği kişi, kendisi isteyerek açar; öteki müvekkile yükleme de yalnız o görünümde yapılır. Müvekkil hiçbir zaman önceden seçili gelmez.
 */
export function CaseReceiptsSection({ caseId, clientId }: { caseId: string; clientId: string }) {
  const cache = useQueryClient();
  const [showAll, setShowAll] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [marking, setMarking] = useState<string | null>(null);
  const only = showAll ? undefined : clientId;
  const query = useQuery({ queryKey: ['case-receipts', caseId, only ?? null], queryFn: () => caseReceiptsApi.list(caseId, only), retry: false });
  const data = query.data;

  const recorded = (message: string) => {
    setNotice(message);
    void cache.invalidateQueries({ queryKey: ['case-receipts', caseId] });
    void cache.invalidateQueries({ queryKey: ['case-advance-ownership', caseId] }); // dayanak evrak listesi
  };

  const download = async (row: CaseReceipt) => {
    setError('');
    try {
      const outcome = downloadVerified(await caseReceiptsApi.content(caseId, row.id), { fileName: row.fileName, fallbackFileName: 'dekont' });
      if (!outcome.ok) setError(outcome.message);
    } catch (e) {
      setError(readRefusalText(e, 'Dekont indirilemedi.'));
    }
  };

  return (
    <Card className="p-4">
      <section aria-label="Dekontlar">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="font-medium text-gray-900">Dekontlar</h2>
          {data?.canUpload && !uploading && <Button size="sm" onClick={() => { setNotice(''); setError(''); setUploading(true); }}>Dekont Yükle</Button>}
        </div>
        {notice && <p role="status" className="mb-2 text-sm text-emerald-700">{notice}</p>}
        {error && <p role="alert" className="mb-2 text-sm text-red-600">{error}</p>}
        {data?.notice && <p role="note" className="mb-2 rounded border border-amber-200 bg-amber-50 p-2 text-sm text-amber-900">{data.notice}</p>}
        {data?.canUpload && uploading && (
          <UploadForm key={only ?? 'bütün'} caseId={caseId} data={data} narrowed={data.canSeeAll && !showAll} onCancel={() => setUploading(false)}
            onDone={(message) => {
              setUploading(false);
              recorded(message);
            }} />
        )}
        {data?.canSeeAll && (
          <button type="button" className="mb-2 text-sm text-blue-600 underline" onClick={() => { setNotice(''); setShowAll((all) => !all); }}>
            {showAll ? 'Yalnız bu müvekkilin dekontlarını göster' : 'Dosyada görebildiğiniz bütün dekontları göster'}
          </button>
        )}
        {query.isLoading && <Spinner className="w-5 h-5" />}
        {query.isError && <p role="alert" className="text-sm text-red-600">{readRefusalText(query.error, 'Dekontlar yüklenemedi.')}</p>}
        {data?.canUpload && data.receipts.length === 0 && <p className="py-4 text-center text-sm text-gray-500">{showAll ? 'Bu dosyada görebildiğiniz yüklenmiş dekont yok.' : 'Bu müvekkil için yüklenmiş dekont yok.'}</p>}
        {data && data.receipts.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {data.receipts.map((row) => (
              <li key={row.id} className="px-3 py-2.5 text-sm">
                <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="break-words font-medium text-gray-900">{row.title}{row.invalid && <span className="ml-2 rounded bg-red-50 px-1.5 py-0.5 text-xs text-red-700">Geçersiz</span>}</p>
                  <p className="break-words text-xs text-gray-600">{[row.clientName, `${row.uploadedBy} yükledi`, dateTime(row.createdAt), size(row.fileSize)].filter(Boolean).join(' · ')}</p>
                  {row.invalid && <p className="break-words text-xs text-red-700">Geçersiz işaretleyen: {row.invalid.by}, {dateTime(row.invalid.at)}. Gerekçe: {row.invalid.reason} Yeni işlemde kullanılamaz.</p>}
                </div>
                <div className="flex shrink-0 flex-col gap-1 sm:flex-row">
                  {data.canInvalidate && !row.invalid && marking !== row.id && (
                    <button type="button" aria-label={`Geçersiz işaretle: ${row.title}`} className="rounded border px-2 py-1 text-xs text-red-700" onClick={() => { setNotice(''); setError(''); setMarking(row.id); }}>Geçersiz işaretle</button>
                  )}
                  <button type="button" aria-label={`İndir: ${row.title}`} className="rounded border px-2 py-1 text-xs" onClick={() => void download(row)}>İndir</button>
                </div>
                </div>
                {marking === row.id && <InvalidateForm caseId={caseId} row={row} onCancel={() => setMarking(null)} onDone={(message) => { setMarking(null); recorded(message); }} />}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Card>
  );
}

/** Gerekçe olmadan gönderilmez; işaret geri alınamaz. */
function InvalidateForm({ caseId, row, onCancel, onDone }: { caseId: string; row: CaseReceipt; onCancel: () => void; onDone: (message: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!reason.trim()) return setError('Dekontun neden geçersiz olduğunu yazın.');
    setBusy(true);
    setError('');
    try {
      onDone((await caseReceiptsApi.invalidate(caseId, row.id, reason.trim())).message);
    } catch (e) {
      setError(toActionError(e, '').transient ? 'Sonuç doğrulanamadı; listeyi yenileyip dekontun durumuna bakın.' : actionRefusalText(e, 'Dekont geçersiz işaretlenemedi.'));
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} noValidate aria-label={`Geçersiz işaretle: ${row.title}`} className="mt-2 space-y-2 rounded border border-red-200 bg-red-50 p-3">
      <p className="text-xs text-gray-700">Belge silinmez, saklanır; yeni işlemde dayanak seçilemez. Bu işaret geri alınamaz. Bir onaya bağlı dekont işaretlenemez.</p>
      <label htmlFor={`invalid-${row.id}`} className={label}>Neden geçersiz?</label>
      <input id={`invalid-${row.id}`} maxLength={500} className={`${field} bg-white`} value={reason} disabled={busy} placeholder="Örneğin: yanlış müvekkil seçildi" onChange={(e) => { setError(''); setReason(e.target.value); }} />
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex flex-col items-start gap-2 sm:flex-row">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
        <Button type="submit" disabled={busy}>{busy ? <Spinner className="w-4 h-4" /> : 'Geçersiz olarak kaydet'}</Button>
      </div>
    </form>
  );
}

function UploadForm({ caseId, data, narrowed, onCancel, onDone }: { caseId: string; data: CaseReceipts; narrowed: boolean; onCancel: () => void; onDone: (message: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [clientId, setClientId] = useState('');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!file) return setError('Dosya seçin.');
    if (!TYPES.includes(file.type)) return setError('Dekont yalnız PDF, JPG ya da PNG dosyası olabilir.');
    if (file.size >= MAX_BYTES) return setError('Dosya 10 MB sınırını aşıyor.');
    if (data.selectionRequired && !clientId) return setError('Dekontun hangi müvekkile ait olduğunu seçin.');
    setBusy(true);
    setError('');
    try {
      const result = await caseReceiptsApi.upload(caseId, { file, ...(clientId ? { clientId } : {}), ...(title.trim() ? { title: title.trim() } : {}) });
      const client = data.selectionRequired && data.clients.find((row) => row.id === result.clientId);
      onDone(client ? `${result.message} Müvekkil: ${client.name}` : result.message);
    } catch (e) {
      const tooLarge = (e as { status?: unknown } | null)?.status === 413;
      setError(tooLarge ? 'Dosya 10 MB sınırını aşıyor. Dekont yüklenmedi.'
        : toActionError(e, '').transient ? 'Sonuç doğrulanamadı; dekont kaydedilmiş olabilir. Yeniden Yükle demek güvenlidir, ikinci kayıt oluşturmaz.'
          : actionRefusalText(e, 'Dekont yüklenemedi.'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-label="Dekont yükle" className="mb-3 grid gap-3 rounded border bg-gray-50 p-3 sm:grid-cols-3">
      <div className="min-w-0">
        <label htmlFor="receipt-file" className={label}>Dekont dosyası (PDF, JPG, PNG; 10 MB altı)</label>
        <input id="receipt-file" type="file" accept=".pdf,.jpg,.jpeg,.png" className={`${field} bg-white`} disabled={busy} onChange={(e) => { setError(''); setFile(e.target.files?.[0] ?? null); }} />
      </div>
      {data.selectionRequired && (
        <div className="min-w-0">
          <label htmlFor="receipt-client" className={label}>Dekontun müvekkili</label>
          <select id="receipt-client" className={field} value={clientId} disabled={busy} onChange={(e) => { setError(''); setClientId(e.target.value); }}>
            <option value="">Müvekkil seçin</option>
            {data.clients.map((client) => <option key={client.id} value={client.id}>{client.detached ? `${client.name} (ayrılmış)` : client.name}</option>)}
          </select>
          <p className="mt-1 text-xs text-gray-600">Listede yalnız mali bilgilerini görme izniniz olan müvekkiller yer alır.{narrowed && ' Başka bir müvekkil için önce dosyada görebildiğiniz bütün dekontları gösterin.'}</p>
        </div>
      )}
      <div className="min-w-0">
        <label htmlFor="receipt-title" className={label}>Açıklama (isteğe bağlı)</label>
        <input id="receipt-title" maxLength={200} className={field} value={title} disabled={busy} placeholder="Boşsa dosya adı yazılır" onChange={(e) => setTitle(e.target.value)} />
      </div>
      <p className="text-xs text-gray-600 sm:col-span-3">
        Dekont para kaydı oluşturmaz; avans hareketinin müvekkilini belirlerken ya da düzeltirken dayanak olarak seçilir. Yüklenen dekont değiştirilemez ve silinemez, yanlışsa yalnız geçersiz işaretlenir; dosyayı ve müvekkili yüklemeden önce denetleyin.
      </p>
      {error && <p role="alert" className="text-sm text-red-600 sm:col-span-3">{error}</p>}
      {/* Sola yaslı: sağ alttaki kayan düğme gönder düğmesinin üstüne gelmesin. */}
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:col-span-3">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
        <Button type="submit" disabled={busy}>{busy ? <Spinner className="w-4 h-4" /> : 'Yükle'}</Button>
      </div>
    </form>
  );
}
