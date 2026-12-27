/**
 * E-G1 testleri — Faiz Türü Kanonik Köprü (interest-type-bridge).
 * Kilitli kararlar: E1 (InterestTypeCode kanonik) · E2 (exhaustive, silent-default YASAK) ·
 * E5 (TS↔Prisma InterestTypeCode parity).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  InterestType as PrismaInterestType,
  InterestTypeCode as PrismaInterestTypeCode,
} from '@prisma/client';
import { InterestTypeCode } from '../../types/domain.types';

/**
 * E5 parity'si ve PR-A1 persistence sözleşmesi doğrudan kaynak-otoritesi olan
 * schema.prisma'dan doğrulanır; generated client çıktısına bağlanmaz.
 */
function readPrismaEnumValues(enumName: string): string[] {
  const schemaPath = path.resolve(__dirname, '../../../../../prisma/schema.prisma');
  const src = fs.readFileSync(schemaPath, 'utf8');
  const m = new RegExp(`enum\\s+${enumName}\\s*\\{([\\s\\S]*?)\\}`).exec(src);
  if (!m) throw new Error(`enum ${enumName} schema.prisma'da bulunamadı`);
  return m[1]
    .split(/\r?\n/)
    .map((l) => l.replace(/\/\/.*/, '').trim()) // satır-içi yorumu şerit (CRLF-güvenli)
    .filter((l) => l.length > 0);
}

function readPrismaModelFields(modelName: string): Map<string, string> {
  const schemaPath = path.resolve(__dirname, '../../../../../prisma/schema.prisma');
  const src = fs.readFileSync(schemaPath, 'utf8');
  const model = new RegExp(`model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(src);
  if (!model) throw new Error(`model ${modelName} schema.prisma'da bulunamadı`);

  const fields = new Map<string, string>();
  for (const rawLine of model[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*/, '').trim();
    if (!line || line.startsWith('@@')) continue;
    const field = /^(\w+)\s+([^\s]+)/.exec(line);
    if (field) fields.set(field[1], field[2]);
  }
  return fields;
}
import {
  mapInterestType,
  mapInterestTypeString,
  mapLegacyClaimItemCompatibilityType,
  mapPersistedInterestTypeCode,
  tryMapInterestType,
  tryMapInterestTypeString,
  UnsupportedInterestTypeError,
} from '../interest-type-bridge';

describe('interest-type-bridge (E-G1)', () => {
  describe('PR-A3 persisted rich authority', () => {
    it.each(Object.values(PrismaInterestTypeCode))('%s persisted code için exact engine code üretir', (code) => {
      expect(mapPersistedInterestTypeCode(code)).toBe(code);
    });

    it('legacy-only ClaimItem adapter yalnız frozen üç mirror değerini kabul eder', () => {
      expect(mapLegacyClaimItemCompatibilityType('YASAL')).toBe(InterestTypeCode.LEGAL_3095);
      expect(mapLegacyClaimItemCompatibilityType('TICARI')).toBe(InterestTypeCode.COMMERCIAL_AVANS_3095_2_2);
      expect(mapLegacyClaimItemCompatibilityType('SABIT')).toBe(InterestTypeCode.COMMERCIAL_FIXED);
      expect(() => mapLegacyClaimItemCompatibilityType('AVANS')).toThrow(UnsupportedInterestTypeError);
      expect(() => mapLegacyClaimItemCompatibilityType('TEMERRUT')).toThrow(UnsupportedInterestTypeError);
      expect(() => mapLegacyClaimItemCompatibilityType('OZEL')).toThrow(UnsupportedInterestTypeError);
      expect(() => mapLegacyClaimItemCompatibilityType('YOKSUN')).toThrow(UnsupportedInterestTypeError);
    });
  });

  describe('mapInterestType — STRICT (Prisma enum yüzeyi)', () => {
    it('YASAL → LEGAL_3095', () => {
      expect(mapInterestType(PrismaInterestType.YASAL)).toBe(InterestTypeCode.LEGAL_3095);
    });

    it('TICARI → COMMERCIAL_AVANS_3095_2_2', () => {
      expect(mapInterestType(PrismaInterestType.TICARI)).toBe(
        InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
      );
    });

    it('AVANS → COMMERCIAL_AVANS_3095_2_2', () => {
      expect(mapInterestType(PrismaInterestType.AVANS)).toBe(
        InterestTypeCode.COMMERCIAL_AVANS_3095_2_2,
      );
    });

    it('TEMERRUT → throw: temerrüt bir oran türü değildir, TTK 1530 varsayılmaz (K-10)', () => {
      expect(() => mapInterestType(PrismaInterestType.TEMERRUT)).toThrow(UnsupportedInterestTypeError);
      expect(tryMapInterestType(PrismaInterestType.TEMERRUT).ok).toBe(false);
    });

    it('SABIT → COMMERCIAL_FIXED (sabit ORAN; sabit tutar değil)', () => {
      expect(mapInterestType(PrismaInterestType.SABIT)).toBe(InterestTypeCode.COMMERCIAL_FIXED);
    });

    it('YOKSUN → throw (UNSUPPORTED) ve SESSİZCE LEGAL_3095 OLMAZ', () => {
      expect(() => mapInterestType(PrismaInterestType.YOKSUN)).toThrow(
        UnsupportedInterestTypeError,
      );
      // Hukuki kritik: yoksun kalınan kâr ≠ faiz; default'a düşmediğini açıkça doğrula.
      let captured: unknown;
      try {
        mapInterestType(PrismaInterestType.YOKSUN);
      } catch (e) {
        captured = e;
      }
      expect(captured).toBeInstanceOf(UnsupportedInterestTypeError);
      expect((captured as UnsupportedInterestTypeError).reason).toBe('UNSUPPORTED');
      expect((captured as UnsupportedInterestTypeError).input).toBe('YOKSUN');
    });

    it('Prisma InterestType enum 6 değerinin TAMAMI ele alınır (sessiz boşluk yok)', () => {
      const values = Object.values(PrismaInterestType);
      expect(values.sort()).toEqual(
        ['AVANS', 'SABIT', 'TEMERRUT', 'TICARI', 'YASAL', 'YOKSUN'].sort(),
      );
      // Her değer ya map'lenir ya da bilinçli throw eder — silent default yoktur.
      for (const v of values) {
        const r = tryMapInterestType(v);
        if (v === 'YOKSUN' || v === 'TEMERRUT') {
          expect(r.ok).toBe(false);
        } else {
          expect(r.ok).toBe(true);
        }
      }
    });
  });

  describe('mapInterestTypeString — STRICT (string/Due yüzeyi)', () => {
    it('OZEL → CONTRACTUAL (yalnız string yüzeyi)', () => {
      expect(mapInterestTypeString('OZEL')).toBe(InterestTypeCode.CONTRACTUAL);
    });

    it('6 Prisma enum değeri string yoluyla da çalışır (case-insensitive + trim)', () => {
      expect(mapInterestTypeString(' yasal ')).toBe(InterestTypeCode.LEGAL_3095);
      expect(mapInterestTypeString('Ticari')).toBe(InterestTypeCode.COMMERCIAL_AVANS_3095_2_2);
      expect(mapInterestTypeString('SABIT')).toBe(InterestTypeCode.COMMERCIAL_FIXED);
    });

    it('YOKSUN string yolunda da throw (UNSUPPORTED)', () => {
      expect(() => mapInterestTypeString('YOKSUN')).toThrow(UnsupportedInterestTypeError);
    });

    it('bilinmeyen string → throw (UNKNOWN)', () => {
      expect(() => mapInterestTypeString('BILINMEYEN')).toThrow(UnsupportedInterestTypeError);
      expect(() => mapInterestTypeString('')).toThrow(UnsupportedInterestTypeError);
    });
  });

  describe('tryMap* — YUMUŞAK (diagnostic) yol', () => {
    it('geçerli değer → { ok: true, code }', () => {
      expect(tryMapInterestType(PrismaInterestType.YASAL)).toEqual({
        ok: true,
        code: InterestTypeCode.LEGAL_3095,
      });
    });

    it('YOKSUN → { ok: false, reason: UNSUPPORTED }', () => {
      expect(tryMapInterestType(PrismaInterestType.YOKSUN)).toEqual({
        ok: false,
        reason: 'UNSUPPORTED',
        input: 'YOKSUN',
      });
    });

    it('bilinmeyen string → { ok: false, reason: UNKNOWN }', () => {
      expect(tryMapInterestTypeString('XYZ')).toEqual({
        ok: false,
        reason: 'UNKNOWN',
        input: 'XYZ',
      });
    });

    it('OZEL string → { ok: true, CONTRACTUAL }', () => {
      expect(tryMapInterestTypeString('OZEL')).toEqual({
        ok: true,
        code: InterestTypeCode.CONTRACTUAL,
      });
    });
  });

  describe('E5 — TS ↔ Prisma InterestTypeCode parity (schema kaynağı, drift kilidi)', () => {
    it('iki enum değer kümesi BİREBİR eşittir (COMMERCIAL_FIXED dahil)', () => {
      const tsValues = Object.values(InterestTypeCode).sort();
      const prismaValues = readPrismaEnumValues('InterestTypeCode').sort();
      expect(tsValues).toEqual(prismaValues);
    });

    it('COMMERCIAL_FIXED her iki tarafta da vardır', () => {
      expect(Object.values(InterestTypeCode)).toContain('COMMERCIAL_FIXED');
      expect(readPrismaEnumValues('InterestTypeCode')).toContain('COMMERCIAL_FIXED');
    });

    it('PR-A1: Due rich-code alanı nullable, legacy alanı korunmuş', () => {
      const fields = readPrismaModelFields('Due');
      expect(fields.get('interestTypeCode')).toBe('InterestTypeCode?');
      expect(fields.get('interestType')).toBe('String?');
    });

    it('PR-A1: ClaimItem rich-code alanı nullable, legacy alanı korunmuş', () => {
      const fields = readPrismaModelFields('ClaimItem');
      expect(fields.get('interestTypeCode')).toBe('InterestTypeCode?');
      expect(fields.get('interestType')).toBe('InterestType?');
    });
  });
});
