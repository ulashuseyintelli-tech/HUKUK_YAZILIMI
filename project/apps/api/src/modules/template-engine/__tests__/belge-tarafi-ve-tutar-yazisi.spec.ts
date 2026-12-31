import { BadRequestException } from '@nestjs/common';
import { amountInWords } from '../amount-in-words';
import { checkDrawerIndex, debtorIdentityColumns, estateHeirsOf, executionOfficeTitle, fullAddressLine, pickDocumentDebtor } from '../document-party';

const kod = (run: () => unknown) => {
  try {
    return { sonuc: run() };
  } catch (error) {
    return { kod: ((error as BadRequestException).getResponse() as { code: string }).code };
  }
};

describe('tutarın yazıyla ifadesi', () => {
  it.each([
    [777.43, 'TRY', 'YediyüzYetmişYedi Türk Lirası Kırk Üç Kuruş'],
    [1234.5, 'USD', 'BinİkiyüzOtuzDört Amerikan Doları Elli Sent'],
  ])('%s %s kendi para birimiyle yazılır', (tutar, birim, metin) => {
    expect(amountInWords(tutar, birim).replace(/\s+/g, '')).toBe(metin.replace(/\s+/g, ''));
  });
});

describe('belgedeki taraf', () => {
  it('numara sütunu borçlunun türünden seçilir: şirketin on haneli numarası TCKN diye yazılmaz', () => {
    expect(debtorIdentityColumns({ type: 'COMPANY', identityNo: '1234567890' } as never)).toEqual({ taxNo: '1234567890' });
    expect(debtorIdentityColumns({ type: 'INDIVIDUAL', tckn: '10000000146' } as never)).toMatchObject({ identityNo: '10000000146' });
  });

  it('adres ilçe ve ille birlikte yazılır, tekrar etmez; daire adına ikinci müdürlük eklenmez', () => {
    expect(fullAddressLine({ address: 'Gülşah Sokak No:1', district: 'Üsküdar', city: 'İstanbul' })).toBe('Gülşah Sokak No:1 / Üsküdar / İstanbul');
    expect([executionOfficeTitle({ name: '3. İcra Müdürlüğü', city: 'İzmir' }), executionOfficeTitle({ name: 'İzmir 3. İcra', city: 'İzmir' })]).toEqual(['İzmir 3. İcra Müdürlüğü', 'İzmir 3. İcra MÜDÜRLÜĞÜ']);
  });

  it('birden çok borçluda seçim istenir; dosyada olmayan borçlu reddedilir', () => {
    const borclular = [{ id: 'a' }, { id: 'b' }];
    expect([pickDocumentDebtor([borclular[0]]), pickDocumentDebtor(borclular, 'b')]).toEqual(borclular);
    expect([kod(() => pickDocumentDebtor(borclular)), kod(() => pickDocumentDebtor(borclular, 'yok'))]).toEqual([{ kod: 'BORCLU_SECILMEDI' }, { kod: 'BORCLU_DOSYADA_YOK' }]);
  });

  it('düzenleyen yalnız kayıttan bulunur; kayıt yetmiyorsa tahmin edilmez', () => {
    const satir = (role: string, name: string) => ({ role, debtor: { name, type: 'INDIVIDUAL', tckn: null, vkn: null, identityNo: null } });
    const iki = [satir('CIRANTA', 'Sentetik Ciranta'), satir('KESIDECI', 'Sentetik Keşideci')];
    expect([checkDrawerIndex(iki as never, {}), checkDrawerIndex([iki[0], iki[0]] as never, {})]).toEqual([1, null]);
    expect(kod(() => estateHeirsOf([], true))).toEqual({ sonuc: undefined });
  });
});
