import 'reflect-metadata';
import { ClaimItemType } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateClaimItemDto } from '../../claim-item/dto/claim-item.dto';
import { CreateCaseDto, CreateDueDto, DueDto, DueType, OpeningClaimPreviewRequestDto, UpdateDueDto } from '../dto/case.dto';

/**
 * FINAL-R04: sihirbazın "Alacak kalemi türü seçilmelidir." doğrulama iletisi kalem açıklaması olarak kaydediliyor ve
 * takip talebine yazılıyordu. Eski / başka bir istemci aynı metni gönderirse sunucu yeni kaydı reddeder.
 */
const ILETI = 'Alacak kalemi türü seçilmelidir.';
const due = (description?: string) => ({ type: DueType.PRINCIPAL, amount: 1000, dueDate: '2026-01-01', ...(description === undefined ? {} : { description }) });
const messages = async (cls: new () => object, body: object) => JSON.stringify(await validate(plainToInstance(cls, body)));

describe('kalem açıklaması doğrulama iletisi olamaz', () => {
  it.each([ILETI, `  ${ILETI} `, ILETI.slice(0, -1)])('%p yeni alacak kaleminde reddedilir; neden Türkçe yazar', async (text) => {
    for (const cls of [DueDto, CreateDueDto]) {
      const out = await messages(cls, due(text));
      expect(out).toContain('"property":"description"');
      expect(out).toContain('Kalem açıklaması yerine doğrulama iletisi gelmiş');
    }
  });

  it('dosya açılışı, açılış önizlemesi ve doğrudan kalem ekleme aynı metni reddeder', async () => {
    expect(await messages(CreateCaseDto, { dues: [due(ILETI)] })).toContain('Kalem açıklaması yerine doğrulama iletisi gelmiş');
    expect(await messages(OpeningClaimPreviewRequestDto, { dues: [due(ILETI)] })).toContain('Kalem açıklaması yerine doğrulama iletisi gelmiş');
    expect(await messages(CreateClaimItemDto, { itemType: ClaimItemType.PRINCIPAL, description: ILETI })).toContain('Kalem açıklaması yerine doğrulama iletisi gelmiş');
  });

  it.each(['Genel Alacak', 'Alacak kalemi türü seçilmelidir. Genel alacak', '', undefined])('gerçek açıklama (%p) geçer', async (text) => {
    expect(await validate(plainToInstance(CreateDueDto, due(text)))).toEqual([]);
  });

  it('eski kaydın düzenlenmesi engellenmez: istemci değişmemiş açıklamayı geri gönderebilir', async () => {
    expect(await validate(plainToInstance(UpdateDueDto, { amount: 5, description: ILETI }))).toEqual([]);
  });
});
