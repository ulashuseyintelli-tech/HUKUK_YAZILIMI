'use client';

import { Button } from '@hukuk/ui';
import type { AddressNoticeDTO, RegistryDecisionDTO } from '@/lib/api';

/** Yanıt kaydedildikten sonra bilinmesi gerekenler: doğrulanmayan adresler ve kaynak bilgisinden karar çıkıp çıkmadığı. Kullanıcı kapatana kadar görünür. */
export function ResponseOutcome({ notices, decision, onDone }: { notices: AddressNoticeDTO[]; decision?: RegistryDecisionDTO; onDone: () => void }) {
  return (
    <>
      <div role="status" className="p-4 overflow-y-auto max-h-[60vh] space-y-3 text-sm">
        {decision && (
          <p className={`p-3 border rounded-lg ${decision.applied ? 'border-green-200 bg-green-50 text-green-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
            {decision.message}
          </p>
        )}
        {notices.length > 0 && <p className="font-medium">Sorgu sonucu kaydedildi. Aşağıdaki adresler doğrulanmış sayılmadı:</p>}
        {notices.map((notice, index) => (
          <div key={index} className="p-3 border border-amber-200 bg-amber-50 rounded-lg text-amber-900">
            <p className="font-medium break-words">{notice.address}</p>
            <p>{notice.message}</p>
          </div>
        ))}
      </div>
      <div className="flex justify-end p-4 border-t bg-gray-50">
        <Button onClick={onDone}>Tamam</Button>
      </div>
    </>
  );
}
