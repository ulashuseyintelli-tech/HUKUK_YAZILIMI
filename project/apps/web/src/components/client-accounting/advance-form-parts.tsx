'use client';

import type { UseQueryResult } from '@tanstack/react-query';
import { Button, Spinner } from '@hukuk/ui';
import type { AdvanceEvidence } from '@/lib/api';
import type { AdvanceOwnerPreview, AdvanceOwnership } from '@/lib/api/case-balance-owner';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { readRefusalText } from './read-refusal';

/** Avans hareketleri bölümündeki belgeli formların ortak parçaları. */
export const field = 'w-full border rounded px-3 py-2 text-sm';
export const labelClass = 'block text-xs font-medium text-gray-600 mb-1';

export function ClientSelect({ id, data, value, onChange, withDetached = false, label = 'Hareketin müvekkili' }: {
  id: string; data: AdvanceOwnership; value: string; onChange: (value: string) => void; withDetached?: boolean; label?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Müvekkil seçin</option>
        {data.clients.filter((c) => c.linked || (withDetached && c.detached)).map((c) => <option key={c.id} value={c.id}>{c.linked ? c.name : `${c.name} (ayrılmış)`}</option>)}
      </select>
    </div>
  );
}

const NO_EVIDENCE = 'Bu dosyada dayanak gösterilebilecek kayıtlı evrak yok; evrak olmadan talep gönderilemez. Dekontu bu sayfadaki Dekontlar bölümünden yükleyebilirsiniz.';

export function EvidenceSelect({ id, label = 'Dayanak evrak', documents, value, onChange, emptyText = NO_EVIDENCE }: { id: string; label?: string; emptyText?: string; documents: AdvanceEvidence[]; value: string; onChange: (value: string) => void }) {
  return (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} className={field} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Evrak seçin</option>
        {documents.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
      </select>
      {documents.length === 0 && <p className="mt-1 text-xs text-amber-800">{emptyText}</p>}
    </div>
  );
}

/** Talepten önce müvekkilin önce / sonra avansı; sunucunun hesabıdır. */
export function AdvanceEffect({ preview }: { preview: UseQueryResult<AdvanceOwnerPreview> }) {
  return (
    <div className="text-xs sm:col-span-3" aria-label="Avans etkisi" role="group">
      {preview.isError && <p role="alert" className="text-red-600">{readRefusalText(preview.error, 'Avans etkisi hesaplanamadı.')}</p>}
      {preview.isFetching && <p className="text-gray-600">Avans etkisi hesaplanıyor…</p>}
      {preview.data?.clients.map((c) => (
        <p key={c.clientId} className={Number(c.openAmount ?? 0) > 0 ? 'font-medium text-red-700' : 'text-gray-700'}>
          {c.name}: {c.advanceBefore === null || c.advanceAfter === null ? 'eski bir hareketin para birimi farklı olduğu için avans hesaplanamıyor.' : `${formatMoneyString(c.advanceBefore, preview.data.currency)} → ${formatMoneyString(c.advanceAfter, preview.data.currency)}`}
          {Number(c.openAmount ?? 0) > 0 && ` · Açık tutar ${formatMoneyString(c.openAmount!, preview.data.currency)}; açık kapanmadan bu müvekkil için yeni gider yazılamaz.`}
        </p>
      ))}
      {preview.data?.othersNote && <p role="note" className="text-amber-800">{preview.data.othersNote}</p>}
    </div>
  );
}

export function FormButtons({ busy, blocked = false, onCancel }: { busy: boolean; blocked?: boolean; onCancel: () => void }) {
  return (
    // Sola yaslı: sağ alttaki kayan düğme gönder düğmesinin üstüne gelmesin.
    <div className="flex flex-col items-start gap-2 sm:flex-row sm:col-span-3">
      <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>Vazgeç</Button>
      <Button type="submit" disabled={busy || blocked}>{busy ? <Spinner className="w-4 h-4" /> : 'Onaya gönder'}</Button>
    </div>
  );
}

/** Kişinin beyanı: evrakta müvekkilin adı yazıyor mu? Yazmıyorsa farklı ikinci evrak zorunludur (soru 12-A; kuralı sunucu uygular). */
export interface NamedDocument {
  clientNamedInDocument?: boolean;
  supportingDocumentRef: string;
}

export function namedDocumentRefusal(value: NamedDocument, documentRef: string): string | null {
  if (value.clientNamedInDocument === undefined) return 'Dayanak evrakta müvekkilin adının yazıp yazmadığını seçin.';
  if (!value.clientNamedInDocument && (!value.supportingDocumentRef || value.supportingDocumentRef === documentRef)) {
    return 'Evrakta müvekkilin adı yazmıyorsa tek başına yetmez; farklı bir ikinci evrak seçin.';
  }
  return null;
}

export function NamedDocumentChoice({ id, documents, value, onChange }: { id: string; documents: AdvanceEvidence[]; value: NamedDocument; onChange: (value: NamedDocument) => void }) {
  const option = (named: boolean, text: string) => (
    <label className="mr-4 text-sm">
      <input type="radio" name={`${id}-named`} checked={value.clientNamedInDocument === named} onChange={() => onChange({ ...value, clientNamedInDocument: named })} /> {text}
    </label>
  );
  return (
    <>
      <fieldset>
        <legend className={labelClass}>Evrakta müvekkilin adı yazıyor mu?</legend>
        {option(true, 'Yazıyor')}
        {option(false, 'Yazmıyor')}
      </fieldset>
      {value.clientNamedInDocument === false && (
        <EvidenceSelect id={`${id}-supporting`} label="İkinci (destekleyici) evrak" documents={documents} value={value.supportingDocumentRef} onChange={(supportingDocumentRef) => onChange({ ...value, supportingDocumentRef })} />
      )}
    </>
  );
}
