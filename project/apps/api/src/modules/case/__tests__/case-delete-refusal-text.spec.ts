/**
 * R06g Ü-4 — dosya silme reddinin metni düz Türkçedir; kod adı ve yabancı terim yazmaz.
 * İzin ve hareket denetimi ayrı testlerdedir (`case-permanent-delete.http…`, `case-delete-financial-guard`); burada açık sayılırlar.
 */
jest.mock('../case-permanent-delete', () => ({
  ...jest.requireActual('../case-permanent-delete'),
  assertPermanentDeleteAllowedFor: jest.fn(async () => 'OFFICE'),
  caseHasFinancialMovement: jest.fn(async () => false),
}));

import { CaseService } from '../case.service';

const refusal = async (rowsPerModel: number, deleteError?: Error): Promise<{ code: string; message: string }> => {
  const stub = {} as never;
  const service = new CaseService(stub, stub, stub, stub, stub, stub, stub, stub, stub, stub);
  const db = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => (key === '$transaction' ? async () => { throw deleteError; } : { count: async () => rowsPerModel }),
  });
  Object.assign(service, { prisma: db, findOne: async () => ({ id: 'case-1', fileNumber: 'F-1' }) });
  return service.delete('tenant-1', 'case-1', 'user-1').then(
    () => { throw new Error('ret beklenirken silindi'); },
    (error) => error.getResponse(),
  );
};
const CODE_NAME = /[a-zçğıöşü][A-Z]|\([A-Z]|reversal|intake|footprint/;

describe('dosya silme reddi düz Türkçedir', () => {
  it('on beş kayıt türünün hepsi adıyla ve adediyle yazılır', async () => {
    const { code, message } = await refusal(1);
    expect(code).toBe('CASE_DELETE_FINANCIAL_ACTIVITY');
    expect(message).toBe(
      'Dosya silinemez: hukuki ya da mali geçmişi var (1 tahsilat, 1 mahsup, 1 müvekkile ödeme, 1 elle yapılmış ters kayıt, 1 defter kaydı, 1 alacak kalemi, ' +
        '1 vade kaydı, 1 tebligat, 1 masraf talebi, 1 sahibi bekleyen gider, 1 görev, 1 karar kaydı, 1 olay kaydı, 1 belge, 1 hesap kaydı). İz taşıyan dosyalar kalıcı silinemez; ' +
        'dosyayı kapatın ya da arşivleyin; hatalı mali kaydı geçersiz işaretleyin ya da ters kayıtla düzeltin.',
    );
    expect(message).not.toMatch(CODE_NAME);
  });

  it('sayılmayan bağlı kayıt yüzünden silinemeyen dosyanın reddi de kod adı taşımaz', async () => {
    const { code, message } = await refusal(0, Object.assign(new Error('fk'), { code: 'P2003' }));
    expect(code).toBe('CASE_DELETE_RESTRICTED_RELATION');
    expect(message).toMatch(/müvekkil ekstresi, onay talebi ya da bilgi formu/);
    expect(message).not.toMatch(CODE_NAME);
  });
});
