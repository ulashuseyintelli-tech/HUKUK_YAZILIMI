import {
  createClientFinancialDisclosureRenderInput,
  parseClientFinancialDisclosureRenderOutput,
  serializeClientFinancialDisclosureRenderOutput,
} from '../client-financial-disclosure-renderer.contract';
import {
  CLIENT_FINANCIAL_DISCLOSURE_FILE_NUMBER_LABEL,
  renderClientFinancialDisclosure,
} from '../client-financial-disclosure-renderer';

const BASE_INPUT = {
  disclosureId: 'opaque-disclosure-version',
  version: 1,
  fileNumber: '2026/42',
  currency: 'TRY',
  totalCollected: '1234567.89',
  clientNetAmount: '1000000.00',
  lines: [
    { type: 'CONTRACTUAL_FEE_WITHHELD', amount: '234567.89' },
    { type: 'CLIENT_PAYABLE', amount: '1000000.00' },
  ],
  approvedAt: '2026-08-08T12:00:00.000Z',
  notifiedAt: null,
  publishedAt: '2026-08-08T12:34:56.000Z',
  isCurrentEffective: true,
  supersedesDisclosureId: null,
  supersededByDisclosureId: null,
  isReversed: false,
  correctionReason: null,
  remittanceStatus: 'PUBLISHED',
} as const;

describe('CLIENT-ACCOUNTING-DELIVERY R01 / X2-B02 — deterministic Turkish renderer', () => {
  // F09 R03 PR-2 (tercih 6): "Yayın tarihi" satırı kaldırıldı — tam metin beklentisi bilinçli güncellendi.
  it('owner-ratified fileNumber, Turkish labels ve exact decimal formatını üretir', () => {
    const result = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput(BASE_INPUT),
    );

    expect(CLIENT_FINANCIAL_DISCLOSURE_FILE_NUMBER_LABEL).toBe('Büro dosya no');
    expect(result).toEqual({
      contractVersion: 'ClientFinancialDisclosureRenderV1',
      subject: 'Müvekkil finansal bilgilendirmesi — Büro dosya no: 2026/42',
      text: [
        'Müvekkil finansal bilgilendirmesi',
        '',
        'Büro dosya no: 2026/42',
        'Para birimi: TRY',
        'Tahsil edilen toplam: 1.234.567,89 TRY',
        'Müvekkil net payı: 1.000.000,00 TRY',
        '',
        'Kesinti ve dağıtım kalemleri:',
        '- Müvekkile ödenecek net tutar: 1.000.000,00 TRY',
        '- Sözleşmesel ücret kesintisi: 234.567,89 TRY',
      ].join('\n'),
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(result.text).not.toContain('CLIENT_PAYABLE');
    expect(result.text).not.toContain('CONTRACTUAL_FEE_WITHHELD');
  });

  it('input line sırasından, saatten, locale/environment state’inden bağımsızdır', () => {
    const first = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput(BASE_INPUT),
    );
    const reordered = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({
        ...BASE_INPUT,
        lines: [...BASE_INPUT.lines].reverse(),
      }),
    );

    expect(reordered).toEqual(first);
    expect(
      renderClientFinancialDisclosure(createClientFinancialDisclosureRenderInput(BASE_INPUT)),
    ).toEqual(first);
  });

  // F09 R03 PR-2 (tercih 6): metin mühürlenirken sürüm HENÜZ yayımlanmamıştır; eski "Yayın tarihi: Henüz
  // yayımlanmadı" satırı giden her e-postaya giriyordu. Beklenti bilinçli olarak tersine çevrildi.
  it.each([null, '2026-08-08T12:34:56.000Z'])('publishedAt=%s: metinde ve konuda "Yayın tarihi" / "Henüz yayımlanmadı" yoktur', (publishedAt) => {
    const result = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({ ...BASE_INPUT, publishedAt }),
    );
    for (const part of [result.subject, result.text]) {
      expect(part).not.toContain('Yayın tarihi');
      expect(part).not.toContain('Henüz yayımlanmadı');
      expect(part).not.toContain('08.08.2026');
    }
    // Yayın anı metne girmediği için çıktı ondan bağımsızdır (mühür yayınla bayatlamaz).
    expect(result).toEqual(renderClientFinancialDisclosure(createClientFinancialDisclosureRenderInput(BASE_INPUT)));
  });

  it('düzeltme sürümü: konu ve metin "önceki bildirimin düzeltilmiş hâlidir" der; gerekçe metni e-postaya girmez', () => {
    const correction = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({
        ...BASE_INPUT,
        version: 2,
        supersedesDisclosureId: 'opaque-previous-version',
        correctionReason: 'GİZLİ-GEREKÇE sentetik iç not',
      }),
    );
    expect(correction.subject).toBe(
      'Müvekkil finansal bilgilendirmesi (önceki bildirimin düzeltilmiş hâlidir) — Büro dosya no: 2026/42',
    );
    expect(correction.text.split('\n').slice(0, 4)).toEqual([
      'Müvekkil finansal bilgilendirmesi',
      'Bu bildirim, önceki bildirimin düzeltilmiş hâlidir.',
      '',
      'Büro dosya no: 2026/42',
    ]);
    for (const part of [correction.subject, correction.text]) {
      expect(part).not.toContain('GİZLİ-GEREKÇE');
      expect(part).not.toContain('sentetik iç not');
      expect(part).not.toContain('opaque-previous-version');
    }
    // Mühür sözleşmesi aynı: V1, üç anahtar, serileştir → ayrıştır gidiş-dönüşü.
    expect(parseClientFinancialDisclosureRenderOutput(serializeClientFinancialDisclosureRenderOutput(correction))).toEqual(correction);
    expect(correction.contractVersion).toBe('ClientFinancialDisclosureRenderV1');
  });

  it('ilk sürüm (yerine geçtiği sürüm yok): düzeltme ibaresi yoktur; gerekçe alanı dolu olsa da metne girmez', () => {
    const first = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({ ...BASE_INPUT, correctionReason: 'GİZLİ-GEREKÇE' }),
    );
    for (const part of [first.subject, first.text]) {
      expect(part).not.toContain('düzeltilmiş');
      expect(part).not.toContain('GİZLİ-GEREKÇE');
    }
  });

  it.each([
    ['CLIENT_PAYABLE', 'Müvekkile ödenecek net tutar'],
    ['CONTRACTUAL_FEE_WITHHELD', 'Sözleşmesel ücret kesintisi'],
    ['FIRM_EXPENSE_REIMBURSEMENT', 'Büro masraf iadesi'],
    ['CLIENT_EXPENSE_REIMBURSEMENT', 'Müvekkil masraf iadesi'],
    ['OFFSET_CLIENT_ADVANCE', 'Müvekkil avans mahsubu'],
    ['HELD_PENDING_DISTRIBUTION', 'Dağıtım tamamlanana kadar bekletilen tutar'],
    ['OTHER', 'Diğer dağıtım kalemi'],
  ] as const)('%s enum adını client’a sızdırmadan Türkçe etikete dönüştürür', (type, label) => {
    const result = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput({
        ...BASE_INPUT,
        lines: [{ type, amount: '1.00' }],
      }),
    );
    expect(result.text).toContain(`- ${label}: 1,00 TRY`);
    expect(result.text).not.toContain(type);
  });

  it('dosya no veya currency kontrol karakteri içerirse subject/body üretmeden fail-closed kalır', () => {
    expect(() =>
      renderClientFinancialDisclosure(
        createClientFinancialDisclosureRenderInput({
          ...BASE_INPUT,
          fileNumber: '2026/42\nBcc:x',
        }),
      ),
    ).toThrow(TypeError);
    expect(() =>
      renderClientFinancialDisclosure(
        createClientFinancialDisclosureRenderInput({ ...BASE_INPUT, currency: 'TRY\r' }),
      ),
    ).toThrow(TypeError);
  });

  it('approval için subject+text çıktısını canonical serialize eder ve exact frozen payload olarak okur', () => {
    const output = renderClientFinancialDisclosure(
      createClientFinancialDisclosureRenderInput(BASE_INPUT),
    );
    const serialized = serializeClientFinancialDisclosureRenderOutput(output);

    expect(serialized).toBe(
      JSON.stringify({
        contractVersion: 'ClientFinancialDisclosureRenderV1',
        subject: output.subject,
        text: output.text,
      }),
    );
    const parsed = parseClientFinancialDisclosureRenderOutput(serialized);
    expect(parsed).toEqual(output);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it('serbest metni, eski/ek alanlı veya boş sealed payloadı fail-closed reddeder', () => {
    expect(() => parseClientFinancialDisclosureRenderOutput('serbest metin')).toThrow(TypeError);
    expect(() =>
      parseClientFinancialDisclosureRenderOutput(
        JSON.stringify({
          contractVersion: 'ClientFinancialDisclosureRenderV0',
          subject: 'x',
          text: 'y',
        }),
      ),
    ).toThrow(TypeError);
    expect(() =>
      parseClientFinancialDisclosureRenderOutput(
        JSON.stringify({
          contractVersion: 'ClientFinancialDisclosureRenderV1',
          subject: 'x',
          text: 'y',
          internalId: 'forbidden',
        }),
      ),
    ).toThrow(TypeError);
  });
});
