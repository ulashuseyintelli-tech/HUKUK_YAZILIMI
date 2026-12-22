/**
 * FINAL-R01 B06-a2 / B06-c — büronun portal hesabı açma formlarının ortak kuralları (saf).
 * Sentetik veri; gerçek adres / kişi yoktur.
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isMaskedPortalEmail,
  PORTAL_ACCESS_PASSWORD_MIN_LENGTH,
  PORTAL_ACCESS_PASSWORD_MIN_LENGTH_MESSAGE,
  PORTAL_ACCESS_PASSWORD_PLACEHOLDER,
  PORTAL_MASKED_EMAIL_MESSAGE,
  portalAccessEmailSeed,
} from '@/lib/portal-access-form';
import { STAFF_PASSWORD_MIN_LENGTH } from '@/lib/password-policy';

describe('FINAL-R01 B06-a2 — maskeli e-posta formu doldurmaz', () => {
  it.each(['sy****@example.test', 's***@example.test', '****', '****@example.test'])('%s maske sayılır ve alan boş başlar', (masked) => {
    expect(isMaskedPortalEmail(masked)).toBe(true);
    expect(portalAccessEmailSeed(masked)).toBe('');
  });

  it.each(['acik@example.test', 'a*b@example.test', 'a**b@example.test'])('KARŞI ÖRNEK: %s maske sayılmaz ve aynen önden dolar', (address) => {
    expect(isMaskedPortalEmail(address)).toBe(false);
    expect(portalAccessEmailSeed(address)).toBe(address);
  });

  it.each([undefined, null, 0, {}])('metin olmayan değer (%j) alanı boş bırakır', (value) => {
    expect(portalAccessEmailSeed(value)).toBe('');
  });

  it('uyarı iletisi değer taşımaz', () => {
    expect(PORTAL_MASKED_EMAIL_MESSAGE).not.toMatch(/\*|@/);
  });
});

describe('FINAL-R01 B06-c — ilk portal şifresi asgari uzunluğu', () => {
  it('8 dir; ileti ve ipucu aynı sayıyı söyler', () => {
    expect(PORTAL_ACCESS_PASSWORD_MIN_LENGTH).toBe(8);
    expect(PORTAL_ACCESS_PASSWORD_MIN_LENGTH_MESSAGE).toBe('Şifre en az 8 karakter olmalıdır');
    expect(PORTAL_ACCESS_PASSWORD_PLACEHOLDER).toBe('En az 8 karakter');
  });

  it('sunucudaki portal şifre tanımıyla (PORTAL_PASSWORD_MIN_LENGTH) eşittir', () => {
    const source = readFileSync(resolvePath(__dirname, '../../../../api/src/modules/portal/dto/portal-password.dto.ts'), 'utf8');
    const match = source.match(/export const PORTAL_PASSWORD_MIN_LENGTH = (\d+);/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(PORTAL_ACCESS_PASSWORD_MIN_LENGTH);
  });

  it('KARŞI ÖRNEK: personel parolası kuralı ayrıdır ve değişmemiştir (6)', () => {
    expect(STAFF_PASSWORD_MIN_LENGTH).toBe(6);
  });
});
