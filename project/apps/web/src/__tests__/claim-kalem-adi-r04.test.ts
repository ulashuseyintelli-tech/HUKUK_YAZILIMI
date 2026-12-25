import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as payload from '../lib/case-due-payload';

/**
 * FINAL-R04 (sihirbaz, 2. tur): geçerli kalem türünün adı yoksa doğrulama iletisi kalem adı yerine geçiyor, oradan
 * Due.description'a ve takip talebine yazılıyordu. İleti hiçbir yoldan veri olamaz; tanınmayan tür yine reddedilir.
 */
const { buildCreateCaseDuesPayload, CLAIM_KALEM_TURU_VALIDATION_MESSAGE: ILETI, ClaimKalemTuruValidationError } = payload;
const src = (file: string) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const lib = src('lib/case-due-payload.ts');
const mapBlock = lib.slice(lib.indexOf('const CLAIM_KALEM_DUE_TYPE'), lib.indexOf('};', lib.indexOf('const CLAIM_KALEM_DUE_TYPE')));
const TURLER = [...mapBlock.matchAll(/^ {2}([A-Z_]+): '/gm)].map((m) => m[1]);
/** Alacak kalemi formunda türün ekrandaki adı. */
const formAdi = (tur: string) =>
  new RegExp(`\\n  ${tur}: \\{\\s*label: "([^"]+)"`).exec(src('components/claim-item/ProfessionalClaimItemForm.tsx'))?.[1];

describe('alacak kalemi adı', () => {
  it('gönderilebilen HER türün adı var; hiçbiri doğrulama iletisi değil', () => {
    expect(TURLER.length).toBeGreaterThanOrEqual(24);
    for (const tur of TURLER) {
      const ad = payload.claimKalemTuruLabel(tur);
      expect(ad, tur).toBeTruthy();
      expect(ad, tur).not.toContain(ILETI);
    }
  });

  it.each(['ASIL_ALACAK', 'AIDAT', 'KREDI', 'BANKA', 'IPOTEK', 'REHIN', 'NAFAKA_BIRIKIMIS', 'NAFAKA_ISLEYECEK'])(
    '%s ekrandaki adıyla yazılır', (tur) => {
      expect(formAdi(tur)).toBeTruthy();
      expect(payload.claimKalemTuruLabel(tur)).toBe(formAdi(tur));
    });

  it('"Genel Alacak" kaleminin adı "Genel Alacak"tır; önceden adı olan türler değişmedi', () => {
    expect(payload.claimKalemTuruLabel('ASIL_ALACAK')).toBe('Genel Alacak');
    expect(payload.claimKalemTuruLabel('CEK')).toBe('Çek Bedeli');
    expect(payload.claimKalemTuruLabel('FATURA')).toBe('Fatura Alacağı');
    expect(payload.claimKalemTuruLabel('VEKALET_UCRETI')).toBe('Vekalet Ücreti');
  });

  it.each([undefined, null, '', '  ', 'PRINCIPAL', 'toString', '__proto__', 'BILINMEYEN'])('tanınmayan tür (%p) ad almaz, reddedilir', (tur) => {
    expect(() => payload.claimKalemTuruLabel(tur)).toThrow(ClaimKalemTuruValidationError);
    expect(() => payload.mapClaimKalemTuruToDueType(tur)).toThrow(ClaimKalemTuruValidationError);
  });

  it.each([ILETI, ` ${ILETI} `, ILETI.replace(/\.$/, '')])('eski taslaktaki %p açıklaması istekte gönderilmez', (description) => {
    const [due] = buildCreateCaseDuesPayload([{ type: 'PRINCIPAL', description, amount: '10', dueDate: '2026-01-01' }]);
    expect(due.description).toBeUndefined();
    expect(due).toMatchObject({ type: 'PRINCIPAL', amount: 10 });
  });

  it('sihirbaz sayfası iletiyi kalem adı olarak tekrar yazmaz', () => {
    expect(src('app/(dashboard)/cases/new/page.tsx').includes(ILETI)).toBe(false);
  });
});
