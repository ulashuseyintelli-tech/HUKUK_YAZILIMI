'use client';

import { useEffect, useState } from 'react';
import { formatMoneyString } from '@/lib/api/client-accounting';
import { clientStatementApi, clientStatementLineLabel, type ClientStatement } from '@/lib/api/client-statement';
import { readRefusalText } from './read-refusal';

const day = (value: string) => new Date(value).toLocaleDateString('tr-TR', { timeZone: 'Europe/Istanbul' });

/** S34 (A) — onaydan önce ekstrenin dönemi, bakiyeleri ve satırları. Çağrıldığı yer: MonthlyStatementDeliveryRecovery. */
export function StatementPreview({ statementId }: { statementId: string }) {
  const [statement, setStatement] = useState<ClientStatement | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    clientStatementApi.get(statementId).then((value) => { if (active) setStatement(value); })
      .catch((e) => { if (active) setError(readRefusalText(e, 'Ekstre içeriği yüklenemedi; incelemeden onaylamayın.')); });
    return () => { active = false; };
  }, [statementId]);

  if (error) return <p role="alert" className="text-red-600">{error}</p>;
  if (!statement) return <p>Ekstre içeriği yükleniyor…</p>;
  return <div aria-label="Ekstre içeriği" role="region" className="rounded border bg-white p-2 text-xs">
    <p>{day(statement.periodStart)} – {day(statement.periodEnd)} · Açılış: {formatMoneyString(statement.openingBalance, statement.currency)} · Ekstre Net Bakiyesi: {formatMoneyString(statement.closingBalance, statement.currency)}</p>
    {statement.lines?.length ? <ul className="mt-1 divide-y">{statement.lines.map((line) => <li key={line.id} className="py-1">
      {day(line.lineDate)} · {clientStatementLineLabel(line)} · Borç: {formatMoneyString(line.debit, statement.currency)} · Alacak: {formatMoneyString(line.credit, statement.currency)}
    </li>)}</ul> : <p>Bu dönemde hareket yok.</p>}
  </div>;
}
