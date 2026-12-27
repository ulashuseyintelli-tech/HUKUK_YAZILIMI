'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, Spinner } from '@hukuk/ui';
import { clientStatementApi, type AffectedStatement } from '@/lib/api/client-statement';
import { nativeStatementApi } from '@/lib/api/client-statement-native';
import { CLIENT_REACTIVATION_UNAVAILABLE } from '@/lib/client-reactivation';
import { AccountingTable } from './AccountingTable';
import { actionRefusalText, readRefusalText } from './read-refusal';

const REASONS: Record<AffectedStatement['reasons'][number], string> = {
  OTHER_CLIENT_MOVEMENTS: 'Eski kuralla üretildi; dosyadaki başka müvekkilin hareketini içeriyor olabilir.',
  CASE_TOTAL_INTEREST: 'Birden çok müvekkilli dosyanın toplam faizini gösteriyor.',
  OWNER_CHANGED_LATER: 'Kapsadığı bir hareketin müvekkili ekstreden sonra belirlendi ya da düzeltildi.',
  UNVERIFIED_INTEREST: 'Doğrulanmamış oranla hesaplanmış faiz tutarını gösteriyor; belge uyarıyla iner, gönderilmez. Yenilenen ekstrede tutar yazılmaz.',
  COLLECTION_SPLIT_UNVERIFIED: 'Bir tahsilatın anapara ve faiz ayrımı doğrulanamadı ya da tahsilat sonradan geri alındı; belge indirilemez ve gönderilemez.',
};
const KINDS: Record<AffectedStatement['kind'], string> = { CASE: 'Dosya ekstresi', CLIENT: 'Genel ekstre', CURRENCY_SET: 'Para birimi başına ekstre' };
const day = (iso: string) => new Date(iso).toLocaleDateString('tr-TR');

/** Yalnız listeler; yenileme satır satır, onayla ve mevcut "Yenile" (supersede) uçlarıyla yapılır. Toplu işlem ve gönderim yoktur. */
export function AffectedStatements() {
  const cache = useQueryClient();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const query = useQuery({ queryKey: ['affected-client-statements'], queryFn: () => clientStatementApi.listAffected(), retry: false });

  async function renew(item: AffectedStatement) {
    setBusy(true);
    setMessage(null);
    try {
      // Dönem aynen korunur; yeni belge bugünkü kuralla üretilir, eskisi "Yenilendi" olarak durur.
      const set = item.kind === 'CURRENCY_SET' ? await nativeStatementApi.supersede(item.id) : null;
      if (!set) await clientStatementApi.supersede(item.id, { periodStart: item.periodStart, periodEnd: item.periodEnd });
      setMessage(set?.artifactOutcome === 'FAILED'
        ? { text: 'Ekstre yenilendi; PDF seti hazır değil. Gönderim yapılmadı.', failed: true }
        : { text: `Ekstre yenilendi. Gönderim yapılmadı.${set?.deliveries?.length ? ' Dönemin bekleyen aylık teslimi yeni sürüme geçti; gönderim açıkken sonraki aylık koşu yeni sürümü gönderir.' : ''}`, failed: false });
      await cache.invalidateQueries({ queryKey: ['affected-client-statements'] });
    } catch (e) {
      setMessage({ text: actionRefusalText(e, 'Ekstre yenilenemedi.'), failed: true });
    } finally {
      setConfirming(null);
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <Link href="/clients" className="text-sm underline">Müvekkiller</Link>
        <h1 className="text-xl font-bold mt-1">Yenilenmesi Gerekebilecek Ekstreler</h1>
        <p className="text-sm text-gray-600 mt-1">Bu liste hiçbir ekstreyi değiştirmez. Her ekstreyi ayrı ayrı inceleyip yenileyin; yenileme müvekkile gönderim yapmaz.</p>
      </div>
      {message && <p role={message.failed ? 'alert' : 'status'} className={`text-sm ${message.failed ? 'text-red-600' : 'text-emerald-700'}`}>{message.text}</p>}
      {query.isLoading && <Spinner className="w-5 h-5" />}
      {query.isError && <p role="alert" className="text-sm text-red-600">{readRefusalText(query.error, 'Liste yüklenemedi. Bu liste yönetici avukat yetkisi ister.')}</p>}
      {query.data?.incomplete && <p role="note" className="text-sm text-amber-800">Görme yetkiniz olmayan müvekkil ve dosyaların ekstreleri listede gösterilmez; liste eksik olabilir.</p>}
      {query.data && (query.data.items.length === 0
        ? <p className="text-sm text-gray-600">{query.data.incomplete ? 'Görebildiğiniz ekstreler arasında yenilenmesi gereken yok.' : 'Yenilenmesi gereken ekstre bulunmadı.'}</p>
        : (
          <Card className="overflow-auto">
            <AccountingTable head={<><th>Müvekkil</th><th>Ekstre</th><th>Dönem</th><th>Neden</th><th /></>}>
              {query.data.items.map((item) => (
                <tr key={item.id}>
                  <td><Link className="underline" href={`/clients/${item.clientId}/accounting${item.caseId ? `?caseId=${item.caseId}` : ''}`}>{item.clientName}</Link></td>
                  <td>{KINDS[item.kind]}{item.caseNumber ? ` · ${item.caseNumber}` : ''}</td>
                  <td className="whitespace-nowrap">{day(item.periodStart)} – {day(item.periodEnd)}</td>
                  <td>{item.reasons.map((reason) => <div key={reason}>{REASONS[reason] ?? reason}</div>)}</td>
                  <td className="text-right">
                    {item.clientInactive ? (
                      <span className="text-sm text-amber-800">Müvekkil pasif; etkinleştirilmeden yenilenemez. {CLIENT_REACTIVATION_UNAVAILABLE}.</span>
                    ) : confirming === item.id ? (
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(null)}>Vazgeç</Button>
                        <Button size="sm" disabled={busy} onClick={() => renew(item)}>Yenilemeyi onayla</Button>
                      </div>
                    ) : <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setMessage(null); setConfirming(item.id); }}>Yenile</Button>}
                  </td>
                </tr>
              ))}
            </AccountingTable>
          </Card>
        ))}
    </div>
  );
}
