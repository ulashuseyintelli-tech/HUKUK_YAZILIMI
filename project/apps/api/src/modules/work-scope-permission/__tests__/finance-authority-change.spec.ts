import { CLAIM_ITEM_FORMATION_APPROVAL_TARGET_TYPE } from '../../claim-item/formation-intent/claim-item-formation-intent.contract';
import { FORMATION_APPROVAL_TARGET_TYPE } from '../finance-authority-change';

describe('mali yetki değişikliği — yeniden onaya dönen türler', () => {
  it('alacak oluşturma onayının hedef türü, kapalı paketin sözleşmesiyle aynıdır', () => {
    expect(FORMATION_APPROVAL_TARGET_TYPE).toBe(CLAIM_ITEM_FORMATION_APPROVAL_TARGET_TYPE);
  });
});
