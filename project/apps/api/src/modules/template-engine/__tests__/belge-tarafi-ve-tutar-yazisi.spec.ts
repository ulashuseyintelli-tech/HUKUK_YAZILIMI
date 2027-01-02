import { BadRequestException } from '@nestjs/common';
import { assertRemainingDebt } from '../../document/document-amounts';
import { amountInWords } from '../amount-in-words';
import { checkDrawerIndex, debtorIdentityColumns, estateHeirsOf, executionOfficeTitle, fullAddressLine, hasVisibleText, isServableAddress, pickDocumentDebtor, practisingCaseLawyers } from '../document-party';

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

describe('haciz ve satış belgesinin borç kapısı', () => {
  it('kuruşa yuvarlanınca sıfır ya da eksi kalan borçta durur, bir kuruşta geçer', () => {
    expect([0, -5, 0.004, null].map((total) => kod(() => assertRemainingDebt({ total })))).toEqual(Array(4).fill({ kod: 'KALAN_BORC_YOK' }));
    expect([0.01, 777.43].map((total) => kod(() => assertRemainingDebt({ total })))).toEqual(Array(2).fill({ sonuc: undefined }));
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

  it.each([
    ['Sentetik Mah. No:5 İstanbul', undefined, 'İstanbul', 'Sentetik Mah. No:5 İstanbul'],
    ['Sentetik Mah. No:5 ISTANBUL.', undefined, 'İstanbul', 'Sentetik Mah. No:5 ISTANBUL.'],
    ['Sentetik Mah. No:5 IĞDIR', undefined, 'Iğdır', 'Sentetik Mah. No:5 IĞDIR'],
    ['Sentetik Mah. No:5 34710 Kadıköy İstanbul', 'Kadıköy', 'İstanbul', 'Sentetik Mah. No:5 34710 Kadıköy İstanbul'],
    ['Sentetik Mah. Yeniordu', undefined, 'Ordu', 'Sentetik Mah. Yeniordu / Ordu'],
    ['İstanbul Caddesi No:5', undefined, 'İstanbul', 'İstanbul Caddesi No:5 / İstanbul'],
    ['Sentetik Cad. Yeni Konak', 'Konak', 'İzmir', 'Sentetik Cad. Yeni Konak / Konak / İzmir'],
    ['Sentetik Mah. No:5 Çorum', 'Sungurlu', 'Çorum', 'Sentetik Mah. No:5 / Sungurlu / Çorum'],
    ['Sentetik Mah. No:5, ÇORUM', 'Sungurlu', 'Çorum', 'Sentetik Mah. No:5, ÇORUM / Sungurlu'],
    ['Sentetik Mah. No:5 (Çorum)', 'Sungurlu', 'Çorum', 'Sentetik Mah. No:5 / Sungurlu / Çorum'],
    ['Sentetik Cad. No:5 Kadıköy İstanbul 34710', 'Kadıköy', 'İstanbul', 'Sentetik Cad. No:5 Kadıköy İstanbul 34710'],
    ['Sentetik Cad. No:5 Kadıköy İstanbul Türkiye', 'Kadıköy', 'İstanbul', 'Sentetik Cad. No:5 Kadıköy İstanbul Türkiye'],
    ['Sentetik Cad. No:5 İstanbul 34710 TÜRKİYE', 'Kadıköy', 'İstanbul', 'Sentetik Cad. No:5 / Kadıköy / İstanbul 34710 TÜRKİYE'],
    ['Sentetik Cad. No:5 İstanbul/Kadıköy', 'Kadıköy', 'İstanbul', 'Sentetik Cad. No:5 İstanbul/Kadıköy'],
    ['Sentetik Cad. No:5 34710', 'Kadıköy', 'İstanbul', 'Sentetik Cad. No:5 34710 / Kadıköy / İstanbul'],
    ['Sentetik Sok. No:5 Kadıköy', 'Kadıköy', 'İstanbul', 'Sentetik Sok. No:5 Kadıköy / İstanbul'],
    ['Sentetik Sok. No:5/A KADIKÖY', 'Kadıköy', 'İstanbul', 'Sentetik Sok. No:5/A KADIKÖY / İstanbul'],
    ['Sentetik Sok. No:5 Kadıköy 34710', 'Kadıköy', 'İstanbul', 'Sentetik Sok. No:5 Kadıköy 34710 / İstanbul'],
    ['Sentetik Mah. 5. Konak', 'Konak', 'İzmir', 'Sentetik Mah. 5. Konak / Konak / İzmir'],
  ])('il adıyla biten satıra il yeniden eklenmez, ilçe ilden önce yazılır: %s', (address, district, city, beklenen) => {
    expect(fullAddressLine({ address, district, city })).toBe(beklenen);
  });

  it.each(([
    ['Ankara'], ['ANKARA / TÜRKİYE'], ['Istanbul'], ['Kadıköy / İstanbul'], ['Kadıköy'], ['Konak', 'İzmir'], ['Kadıköy ilçesi, İstanbul ili'], ['34710 Kadıköy İstanbul'], ['Merkez / Iğdır'], ['Hani / Diyarbakır'], ['Han', 'Eskişehir'],
    ['19 Mayıs / Samsun'], ['-'], ['.,;/'], ['   '], ['\u200b\u2060'], ['Kadıköy\u200b'],
    ['Çankaya, Çankaya / Ankara'], ['T.C. Ankara'], ['Doğu Bayazıt / Ağrı'], ['Gazi Osman Paşa İstanbul'], ['Mah. Sok. No: İstanbul'], ['Mah. Sok. No: Kadıköy'], ['Mahalle: Sokak: No:'], ['Kadıköy No:'], ['Adres yok'], ['bilinmiyor'], ['Adresi bilinmiyor / Ankara'], ['Kadıköy ilçe merkezi'], ['Köy'], ['PK Ankara'],
  ] as Array<[string, string?]>).map(([adres, il = '']) => [adres, il]))('tebliğe yaramayan adres: %j (il %j)', (adres, il) => {
    expect(isServableAddress(adres, [il])).toBe(false);
  });

  it.each(([
    ['Sentetik Köyü', 'Van'], ['Sentetik Köyü Ağrı'], ['Merkez Mahallesi'], ['Merkez Mah. Ankara'], ['Sentetik Mahallesi Kadıköy İstanbul'], ['PK 77 Ankara'], ['P.K. 5'], ['Posta Kutusu 12 İzmir'], ['Sentetik Sitesi'],
    ['Ankara Caddesi'], ['İstanbul Yolu'], ['Sentetik Plaza Kadıköy'], ['1453/5 İzmir'], ['Sentetik OSB'], ['Kadıköy No:5'], ['SENTETİK MAH'], ['Sentetik Mevkii'], ['Büro Adresi 1'], ['Sentetik Bulvar 9'],
    ['C Blok Kadıköy'], ['Sentetik adres'], ['Yokuşbaşı Sentetik'], ['Merkez Köyü'], ['1453. Sok. Ankara'], ['Sentetik Mah. Sok. No: Ankara'],
  ] as Array<[string, string?]>).map(([adres, il = '']) => [adres, il]))('gerçek adres boşuna reddedilmez: %j (il %j)', (adres, il) => {
    expect(isServableAddress(adres, [il])).toBe(true);
  });

  it('metin olmayan değer adres değildir', () => {
    expect([{ a: 1 }, 5, 1453.5, ['Sentetik Sokak', 'No:5'], true, null, undefined].map((deger) => isServableAddress(deger))).toEqual(Array(7).fill(false));
  });

  it('ilçe ve il ayrıca kayıtlıysa ikisinden biri olmayan yer adı (köy, mevki) adrestir; kayıttaki adın yinelenmesi değildir', () => {
    expect([['Yukarısentetik', 'Sungurlu', 'Çorum'], ['Köyiçi', 'Beşiktaş', 'İstanbul'], ['Sentetikköy', 'Silivri', 'İstanbul']].map(([adres, ilce, il]) => isServableAddress(adres, [ilce, il]))).toEqual([true, true, true]);
    expect(([
      ['Sungurlu', 'Sungurlu', 'Çorum'], ['Sungurlu, Sungurlu / Çorum', 'Sungurlu', 'Çorum'], ['Aksaray', 'Aksaray Merkez', 'Aksaray'], ['Kadıköy', 'Kadıköy Merkez', 'İstanbul'], ['Kadıköy', 'İstanbul', 'İstanbul'],
      ['Yukarısentetik', null, 'Çorum'], ['Yukarısentetik', 'Sungurlu', ''], ['Adres yok', 'Sungurlu', 'Çorum'], ['-', 'Sungurlu', 'Çorum'],
    ] as Array<[string, string | null, string]>).map(([adres, ilce, il]) => isServableAddress(adres, [ilce, il]))).toEqual(Array(9).fill(false));
  });

  it('yalnız görünmez karakter taşıyan metin boştur', () => {
    expect(['', ' \t', '\u200b', '\u2060\ufeff', '\u00ad', '\u3164', '\u2800', '\u202e', null, 5].map(hasVisibleText)).toEqual(Array(10).fill(false));
    expect(['x', '\u200bŞ', '0'].map(hasVisibleText)).toEqual([true, true, true]);
  });

  it('belgede vekil olarak yalnız etkin ve stajyer olmayan dosya avukatı yazılır; sıra korunur', () => {
    const satir = (ad: string, lawyer: object = {}, role = 'ASSIGNED') => ({ role, lawyer: { ad, isActive: true, lawyerRank: 'LAWYER', role: 'EMPLOYEE', ...lawyer } });
    const satirlar = [satir('a'), satir('pasif', { isActive: false }), satir('rütbe', { lawyerRank: 'INTERN' }), satir('eski rol', { role: 'INTERN' }), satir('dosya rolü', {}, 'INTERN'), satir('b'), { role: 'ASSIGNED', lawyer: null }];
    expect(practisingCaseLawyers(satirlar).map((row) => row.lawyer?.ad)).toEqual(['a', 'b']);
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
