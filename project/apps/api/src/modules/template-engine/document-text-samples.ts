/**
 * Onay ekranında ve karar kaydında gösterilen örnek. Belgeyi basan işlevlerle, sentetik tutarlarla kurulur: gösterilen metin belgeye
 * girecek metnin kendisidir, ayrıca yazılmış bir kopyası değildir.
 */
import { DOCUMENT_TEXTS, fillText, isOfficialTextKey, type DocumentTextKey, type WrittenTextKey } from './document-text-registry';
import { officialText } from './official-notice-texts';
import { InterestTypeCode } from '../interest-engine/types/domain.types';
import { planInterestText, type InterestLine, type InterestTextInput } from './interest-text-plan';
import { withSplitInterestSentence } from './split-interest-sentence';
import { interestClause, interestStatement, printAmount, type TemplateInterestInfo } from './template-interest-info';

const FILING = '2026-03-10';
const INFO: TemplateInterestInfo = { type: 'YASAL', rate: 24, description: 'YILLIK %24,00 (YASAL) değişen oranlarda', variableRate: true, accrual: 'ACCRUES', interestTypeCode: InterestTypeCode.LEGAL_3095 };
const line = (over: Partial<InterestLine>): InterestLine => ({
  claimItemId: over.label ?? 'A', label: 'A faturası', amount: 777.43, currency: 'TRY', interestTypeCode: InterestTypeCode.LEGAL_3095, rate: 24, variableRate: true, startDate: FILING, ...over,
});
const contract = (over: Partial<InterestLine>) => line({ interestTypeCode: InterestTypeCode.CONTRACTUAL, rate: 30, variableRate: false, label: 'B sözleşmesi', amount: 61.17, ...over });
const INPUT: InterestTextInput = { info: INFO, lines: [line({})], filingDate: FILING, split: null, withoutInterest: [], accrued: [], fxAccrued: [] };

const SPLIT = { withInterest: { amount: 777.43, labels: ['Asıl Alacak'] }, withoutInterest: { amount: 61.17, labels: ['Masraf'] } };
const SAMPLES: Readonly<Record<Exclude<WrittenTextKey, 'ISLEMIS_FAIZ' | 'TASLAK_ISLEMIS_FAIZ' | 'CEK_TAZMINATI_SORUMLUSU'>, InterestTextInput>> = {
  FAIZ_KARMA: { ...INPUT, split: SPLIT, withoutInterest: [{ amount: 61.17, currency: 'TRY', label: 'Masraf' }] },
  FAIZ_VADELERI_FARKLI: {
    ...INPUT, info: { ...INFO, startsFrom: 'DATES', startDates: [{ amount: 777.43, currency: 'TRY', date: '2026-04-01' }, { amount: 61.17, currency: 'TRY', date: '2026-05-05' }] },
    lines: [line({ startDate: '2026-04-01' }), line({ label: 'B faturası', amount: 61.17, startDate: '2026-05-05' })],
  },
  FAIZ_KALEM_KALEM: { ...INPUT, lines: [line({}), contract({ startDate: '2026-04-01' })], split: SPLIT, withoutInterest: [{ amount: 12.34, currency: 'TRY', label: 'Masraf' }] },
  FAIZ_BITIS_GUNU: { ...INPUT, lines: [line({ endDate: '2026-12-31' }), line({ label: 'B faturası', amount: 61.17, endDate: '2026-02-15' })],
    accrued: [{ claimItemId: 'B', amount: 61.17, currency: 'TRY', label: 'B faturası', fromRateTable: true, endDate: '2026-02-15', periods: [{ from: '2026-01-10', rate: 24 }] }] },
  FAIZ_DONEMLI_ORAN: { ...INPUT, lines: [contract({ agreedPeriods: [{ from: FILING, rate: 30 }, { from: '2026-07-01', rate: 36 }] })] },
  // Yasal faizin resmî tablodaki oranları (legal-3095-rate-table): örnekteki oran gerçek oranla çelişmez
  FAIZ_ORAN_DONEMLERI: {
    ...INPUT, filingDate: '2026-08-15', info: { ...INFO, rate: 31, description: 'YILLIK %31,00 (YASAL) değişen oranlarda' }, lines: [line({ rate: 31, startDate: '2026-08-15' })],
    accrued: [{ claimItemId: 'A', amount: 777.43, currency: 'TRY', label: 'A faturası', periods: [{ from: '2026-06-01', rate: 24 }, { from: '2026-07-31', rate: 31 }] }],
  },
  FAIZ_TEK_ORAN: { ...INPUT, accrued: [{ claimItemId: 'A', amount: 777.43, currency: 'TRY', label: 'A faturası', fromRateTable: true, periods: [{ from: '2026-01-10', rate: 24 }] }] },
  DOVIZ_TL_IKI_DONEM: {
    ...INPUT, info: { ...INFO, onTlEquivalent: true }, fxAccrued: [{ claimItemId: 'A', amount: 3.77, principal: 777.43, currency: 'USD', label: 'A faturası', periods: [{ from: '2026-01-10', rate: 3 }] }],
  },
};

/// <remarks>Çağrıldığı yerler: DocumentTextApprovalService.list(), decide().</remarks>
export function documentTextSample(key: DocumentTextKey): string {
  if (isOfficialTextKey(key)) return officialText(key);
  if (key === 'ISLEMIS_FAIZ') return `[Alacak kalemi satırı: ${fillText(DOCUMENT_TEXTS.ISLEMIS_FAIZ.parts.row, { baslangic: '10.01.2026', bitis: '10.03.2026' })}]`;
  if (key === 'TASLAK_ISLEMIS_FAIZ') return DOCUMENT_TEXTS.TASLAK_ISLEMIS_FAIZ.parts.note;
  if (key === 'CEK_TAZMINATI_SORUMLUSU') return DOCUMENT_TEXTS.CEK_TAZMINATI_SORUMLUSU.parts.note;
  const sample = SAMPLES[key];
  const { info } = planInterestText(sample, new Set(Object.keys(DOCUMENT_TEXTS) as DocumentTextKey[]));
  const sentence = `icra gideri, vek.ücr.${interestClause(info)} ile tahsili talebidir.`;
  const written = key === 'FAIZ_KARMA' ? withSplitInterestSentence(sentence, SPLIT, (amount) => printAmount(amount, 'TRY')) : sentence;
  const row = key === 'DOVIZ_TL_IKI_DONEM' ? `[Alacak kalemi satırı: ${fillText(DOCUMENT_TEXTS.DOVIZ_TL_IKI_DONEM.parts.row, { baslangic: '10.01.2026', takip: '10.03.2026' })}] ` : '';
  return `${row}… tutarındaki alacağın ${written}${interestStatement(info)}`;
}
