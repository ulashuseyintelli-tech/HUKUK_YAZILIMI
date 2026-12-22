/**
 * F08 R03 PR-2 (§3.3) — bilgi talebi e-postası: HTML kaçışı ve tek metin (saf test).
 *
 * Kullanıcının düzenlediği metin HTML gövdeye KAÇIŞLANARAK ve aynı içerikle girer; bağlantı
 * adresi öznitelikte kaçışlıdır; çift kaçış yoktur.
 */
import {
  escapeClientInfoEmailHtml,
  generateClientInfoEmailHtml,
  generateClientInfoEmailHtmlFromText,
} from '../templates/client-info-email.template';

describe('escapeClientInfoEmailHtml', () => {
  it('beş özel karakteri kaçışlar; & önce işlenir (çift kaçış yok)', () => {
    expect(escapeClientInfoEmailHtml(`<a href="x" onclick='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    expect(escapeClientInfoEmailHtml('&lt;')).toBe('&amp;lt;');
  });
  it.each([null, undefined])('%p boş dizeye döner', (value) => {
    expect(escapeClientInfoEmailHtml(value)).toBe('');
  });
  it('dize olmayan değer metne çevrilip kaçışlanır', () => {
    expect(escapeClientInfoEmailHtml(42)).toBe('42');
  });
});

describe('generateClientInfoEmailHtmlFromText', () => {
  const text = 'Sayın <b>Müvekkil</b>,\r\nİkinci satır & "tırnak"\n<script>alert(1)</script>';

  it('metin kaçışlanır; etiket olarak çalışacak hiçbir kullanıcı içeriği kalmaz', () => {
    const html = generateClientInfoEmailHtmlFromText(text);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>Müvekkil</b>');
    expect(html).toContain('&lt;b&gt;Müvekkil&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&amp; &quot;tırnak&quot;');
  });

  it('satır sonları (CRLF / LF) satır kırılımına döner; içerik sırası korunur', () => {
    const html = generateClientInfoEmailHtmlFromText('bir\r\niki\nüç');
    expect(html).toMatch(/bir<br\s*\/?>\s*iki<br\s*\/?>\s*üç/);
  });

  it('bağlantı verilmezse bağlantı bloğu yoktur', () => {
    expect(generateClientInfoEmailHtmlFromText('metin')).not.toContain('href=');
  });

  it('bağlantı adresi öznitelikte kaçışlıdır (öznitelikten çıkış yok)', () => {
    const html = generateClientInfoEmailHtmlFromText('metin', 'https://ornek.invalid/intake/abc"><img src=x onerror=1>');
    expect(html).not.toContain('"><img');
    expect(html).toContain('href="https://ornek.invalid/intake/abc&quot;&gt;&lt;img src=x onerror=1&gt;"');
  });
});

describe('generateClientInfoEmailHtml (varsayılan şablon)', () => {
  it('müvekkil / borçlu / dosya değerleri kaçışlıdır', () => {
    const html = generateClientInfoEmailHtml({
      clientName: '<i>Sentetik Müvekkil</i>',
      debtorName: 'Borçlu & "Ortağı"',
      caseNumber: '2026/<1>',
    } as any);
    expect(html).not.toContain('<i>Sentetik Müvekkil</i>');
    expect(html).toContain('&lt;i&gt;Sentetik Müvekkil&lt;/i&gt;');
    expect(html).toContain('Borçlu &amp; &quot;Ortağı&quot;');
    expect(html).not.toContain('2026/<1>');
  });
});
