import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * F09 R03 PR-2 — GÖNDERİM DÜRÜSTLÜĞÜ (değişmez kural 5.4).
 *
 * Sağlayıcı kabulü ≠ posta kutusuna teslim ≠ okundu ≠ tebellüğ. Büro yalnız e-postayı GÖNDERİR; sağlayıcının
 * kabul ettiğini bilir. FD panellerindeki hiçbir metin bu işlemi "teslim" diye adlandıramaz. "Teslim" sözcüğü
 * yalnız, sağlayıcı kabulünün teslim OLMADIĞINI söyleyen uyarı cümlesinde geçebilir.
 */
const PANELS = ['DisclosureApprovalPanel.tsx', 'DisclosureAuditPanel.tsx', 'DisclosurePreviewPanel.tsx', 'FinancialDisclosureWorkspace.tsx'];
const ALLOWED = ['sağlayıcı kabulü posta kutusuna teslim veya okunma kanıtı değildir'];

describe('F09 R03 PR-2 — FD panelleri gönderimi teslim diye adlandırmaz', () => {
  it.each(PANELS)('%s: "teslim" yalnız "teslim değildir" uyarısında geçer', (file) => {
    let source = readFileSync(join(__dirname, '..', file), 'utf8');
    for (const phrase of ALLOWED) source = source.split(phrase).join('');
    const offending = source.split('\n').filter((line) => /teslim/i.test(line));
    expect(offending).toEqual([]);
  });

  it('onay paneli yayın işlemini "gönderim" olarak adlandırır', () => {
    const source = readFileSync(join(__dirname, '..', 'DisclosureApprovalPanel.tsx'), 'utf8');
    expect(source).toContain('Yayın ve gönderim işlemi tamamlandı.');
    // Yayın hatası gönderim hakkında hüküm vermez: sağlayıcı kabulünden sonra kapı düşmüş olabilir.
    expect(source).not.toContain('Yayın ve gönderim işlemi tamamlanamadı.');
    expect(source).toContain('Yayın tamamlanamadı; gönderim durumu denetim panelinden kontrol edilmelidir.');
    expect(source).toContain('Bildirim yayımlanmadı; gönderim durumu denetim panelinden kontrol edilmelidir.');
  });

  it('denetim paneli sağlayıcı kabulünün teslim / okunma kanıtı olmadığını söylemeye devam eder', () => {
    const source = readFileSync(join(__dirname, '..', 'DisclosureAuditPanel.tsx'), 'utf8');
    expect(source).toContain(ALLOWED[0]);
    expect(source).toContain("PROVIDER_ACCEPTED: 'E-posta sağlayıcısı kabul etti'");
  });
});
