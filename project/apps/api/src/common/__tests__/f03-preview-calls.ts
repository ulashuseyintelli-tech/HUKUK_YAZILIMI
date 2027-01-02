/**
 * `F03_PREVIEW_ROUTES` satırlarının her biri için bir çağrı (sentetik veri). Çağrı işleyiciyi sonuna kadar çalıştırır; istisna,
 * gövde sınıfında doğrulama tanımı olmayan altı uçtur: genel doğrulama dolu gövdeyi her zaman 400 ile reddeder, bu yüzden
 * boş gövdeyle çağrılırlar. Boş gövdede hata veren ikisinde (claim-engine classify, validate) 400 ölçülür.
 * Satır eklenip burada çağrısı yazılmazsa `f03-restricted-role` testi kırılır.
 */
export type PreviewIds = { caseId: string; clientId: string; lawyerId: string; caseClientId: string; expenseRequestId: string; code: string };

const document = {
  fileNumber: '2026/1', filingDate: '2026-01-05', executionOffice: { name: 'Sentetik İcra Dairesi', city: 'Ankara' },
  creditors: [{ type: 'INDIVIDUAL', name: 'Sentetik Alacaklı' }], lawyers: [{ name: 'Sentetik Avukat', barNumber: '1', barCity: 'Ankara' }],
  debtors: [{ type: 'INDIVIDUAL', name: 'Sentetik Borçlu' }],
  claimItems: [{ type: 'PRINCIPAL', description: 'Asıl alacak', amount: 1000, currency: 'TRY' }],
  totals: { principal: 1000, interest: 0, fees: 0, total: 1000, currency: 'TRY' },
  // Soru 6-A: faiz isteyen taslak doğrulanmış oran yokken üretilmez; önizlemenin sonuna kadar gitmesi için faiz istenmez.
  interestInfo: { type: 'YASAL', description: '', variableRate: true, demanded: false },
  caseType: 'GENERAL_EXECUTION', subCategory: 'GENEL', executionPath: 'ILAMSIZ',
};

export { document as f03DraftDocument };

export function f03PreviewCalls(ids: PreviewIds): Record<string, { path?: string; body: object; status?: number }> {
  const manual = { source: 'MANUAL', confidence: 1 };
  return {
    'POST /case-instruments/chain/analyze': { body: { nodes: [{ role: 'DRAWER', party: { type: 'INDIVIDUAL', name: 'Sentetik' }, position: 0, provenance: manual }] } },
    'POST /cases/suggest-type': { body: { text: 'Sentetik çek metni' } },
    'POST /claim-engine/calculate-penalty': { body: { calculatorName: 'bad_check_compensation', principalAmount: 1000 } },
    'POST /claim-engine/classify': { body: { ocrText: 'Sentetik çek metni' }, status: 400 },
    'POST /claim-engine/generate-items': { body: {} },
    'POST /claim-engine/route': { body: {} },
    'POST /claim-engine/validate': { body: { caseType: 'GENERAL_EXECUTION' }, status: 400 },
    'POST /claim-items/calculate-check-penalty': { body: { principalAmount: 1000 } },
    'POST /claim-items/case/:caseId/validate': { path: `/claim-items/case/${ids.caseId}/validate`, body: { caseType: 'GENERAL_EXECUTION', subCategory: 'GENEL' } },
    'POST /claim-items/cek-formation/preview': {
      body: { instruments: [{ amount: 1000, currency: 'TRY', isBounced: true, bounceDate: '2026-01-05' }], debtors: [{ tempId: '1', role: 'KESIDECI' }] },
    },
    'POST /cost-packages/compute': { body: { caseId: ids.caseId, packageCode: ids.code, principalAmount: 1000, acceptIncomplete: true } },
    // Bütün okumalar yapılır, sonra "uygun bakiyeyi aşıyor" yanıtı döner: sentetik dosyada ödenecek müvekkil parası yoktur.
    'POST /client-offsets/preview': {
      body: {
        clientId: ids.clientId, currency: 'TRY', payableCaseId: ids.caseId, payableCaseClientId: ids.caseClientId,
        expenseCaseId: ids.caseId, expenseRequestId: ids.expenseRequestId, amount: '1',
      },
      status: 400,
    },
    'POST /debtors/check-duplicate': { body: { type: 'INDIVIDUAL', tckn: '10000000146' } },
    'POST /documents/templates/:code/preview': { path: `/documents/templates/${ids.code}/preview`, body: { ad: 'Sentetik' } },
    'POST /expense-requests/calculate-preview': { body: { principalAmount: 1000 } },
    'POST /icrabot/v28/compute/:engineName': { path: '/icrabot/v28/compute/SettlementCalculator', body: { totalDebt: 1000, riskScore: 60, debtorBehavior: 'NEUTRAL' }, status: 200 },
    'POST /interest-engine/preview': { body: { principalAmount: 1000, interestType: 'LEGAL_3095', startDate: '2026-01-01', endDate: '2026-02-01' }, status: 200 },
    'POST /limitation-engine/check': { body: { caseType: 'GENERAL_EXECUTION', startDate: '2026-01-01' } },
    'POST /limitation-engine/recommend': { body: { hasInstrument: true, instrumentType: 'CHECK', instrumentStartDate: '2026-01-01' } },
    'POST /notifications/collection-templates': { body: { debtorName: 'Sentetik Borçlu', amount: 1000, currency: 'TRY' } },
    'POST /ocr/classify-text': { body: {}, status: 400 },
    'POST /ocr/supported-formats': { body: {} },
    'POST /poa/check/valid-for-lawyers': { body: { clientId: ids.clientId, lawyerIds: [ids.lawyerId] } },
    ...Object.fromEntries(['haciz-tutanagi', 'icra-emri', 'odeme-emri', 'takip-talebi', 'takip-talebi/download',
      'takip-talebi/preview', 'takip-talebi/udf'].map((name) => [`POST /template-engine/${name}`, { body: document }])),
    // YR-1: ekrandaki taslak ilam bilgisi taşımaz; icra emri taslağı belge üretmeden durur (yazma yine yok).
    'POST /template-engine/icra-emri': { body: document, status: 400 },
    'POST /uyap/xml/validate': { body: { xml: '<exchangeData><dosyalar></dosyalar></exchangeData>' } },
    'POST /validation-gate/bank-claim-validation': { body: { mahiyetCode: 'BANKA' } },
  };
}
