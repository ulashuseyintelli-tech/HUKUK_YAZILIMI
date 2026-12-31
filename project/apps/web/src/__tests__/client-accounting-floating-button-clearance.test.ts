import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Sağ alttaki kayan "Hızlı İşlemler" düğmesi muhasebe sayfasındaki formların gönder düğmesini örtmemeli. jsdom yerleşim hesaplamaz;
 * burada yalnız yerleşim kuralının durduğu denetlenir (örtüşme gerçek tarayıcıda 320, 375, 700 ve 1440 px'te ölçüldü).
 */
const source = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');

const LEFT = /className="flex flex-col items-start gap-2 sm:flex-row(?: sm:col-span-\d)?"/;

describe('muhasebe sayfası ve kayan düğme', () => {
  it('ortak form düğmeleri aynı yerleşimdedir', () => {
    expect(source('components/client-accounting/advance-form-parts.tsx').split('function FormButtons')[1]).toMatch(LEFT);
  });

  it.each([
    ['components/client-accounting/AdvanceMovementsSection.tsx', 2, 2],
    ['components/client-accounting/CaseReceiptsSection.tsx', 2, 2], // yükleme + geçersiz işaretleme (soru 63-A)
    ['components/client-accounting/HeldClientMessagesSection.tsx', 0, 1], // önizleme (soru 15-A); form değildir
    ['components/client-accounting/BalanceDifferenceNotice.tsx', 2, 2], // müvekkile yazma + büro zararı (S33-A)
    ['components/client-accounting/OffsetSplitForm.tsx', 1, 1],
    ['components/client-accounting/UnownedExpenseSection.tsx', 2, 2], // kayıt + aktarım (S33-A)
    ['components/client-accounting/ManualJournalSection.tsx', 2, 2], // yeni fiş + ters kayıt (S16-A)
  ])('%s: form düğmeleri sola yaslıdır, dar ekranda alt alta durur', (path, forms, rows) => {
    const code = source(path);
    expect(code.match(/<form /g) ?? []).toHaveLength(forms);
    // Düğmeler ya formda bu sınıfla yazılır ya da aynı sınıfı taşıyan ortak `FormButtons` ile gelir.
    expect(code.match(new RegExp(`${LEFT.source}|<FormButtons `, 'g'))).toHaveLength(rows);
    expect(code).not.toMatch(/justify-end/);
  });

  it('dosya görünümünün altında kayan düğme kadar boşluk vardır; geniş ekranda sabit yükseklikli Genel Cari görünümü değişmez', () => {
    const page = source('app/(dashboard)/clients/[clientId]/accounting/page.tsx');
    expect(page).toContain("scope === 'client' ? 'overflow-auto xl:overflow-hidden [&>*]:shrink-0 xl:[&>*]:shrink' : 'overflow-auto pb-24 [&>*]:shrink-0'");
  });
});
