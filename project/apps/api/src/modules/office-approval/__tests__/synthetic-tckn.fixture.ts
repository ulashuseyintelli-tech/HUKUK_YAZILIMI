/**
 * Denetim hanesi kuralını sağlayan ÜRETİLMİŞ kimlik numarası (gerçek kişi değildir).
 * Aynı `n` aynı kişiyi, farklı `n` farklı kişiyi temsil eder: onay testlerinde "kanıtlı kişi" (B03-b) bununla kurulur.
 */
export function syntheticTckn(n: number): string {
  const first9 = String(100000000 + n * 1111111);
  const d = first9.split('').map(Number);
  const d10 = ((((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10) + 10) % 10;
  const d11 = (d.reduce((a, b) => a + b, 0) + d10) % 10;
  return first9 + String(d10) + String(d11);
}
