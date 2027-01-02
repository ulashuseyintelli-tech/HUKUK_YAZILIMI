import { PdfService } from '../pdf.service';

/** Alt yazılı PDF: ikinci sayfaya taşan metin hata vermez, alt yazı fazladan sayfa açmaz. */
describe('PdfService alt yazı ve sayfa sayısı', () => {
  const pages = async (lines: number, footer?: string) => {
    const pdf = await new PdfService().generateFromText({ title: 'Baslik', content: Array.from({ length: lines }, (_, i) => `satir ${i}`).join('\n'), footer });
    return pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length;
  };

  it.each([1, 5, 60, 200])('%s satır: alt yazılı ve alt yazısız sayfa sayısı aynı', async (lines) => {
    const plain = await pages(lines);
    expect(plain).toBeGreaterThanOrEqual(lines > 50 ? 2 : 1);
    expect(await pages(lines, 'Dosya No: 1')).toBe(plain);
  });
});
