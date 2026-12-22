import { describe, expect, it } from 'vitest';
import { buildApiHttpError } from '../api-error';
import { taskLeaveConfirmation, taskSaveErrorMessage } from '../task-leave-confirmation';

const body = { code: 'ON_LEAVE_CONFIRMATION_REQUIRED', confirmation: ' teyit ', message: 'Özel ayrıntı' };

describe('Manuel görev ataması için izin teyidi', () => {
  it('teyit değerini değiştirmez, özel yanıtın mesajını göstermez', () => {
    const error = buildApiHttpError(body, 409);
    expect(taskLeaveConfirmation(error, 'u1')).toBe(' teyit ');
    expect(taskSaveErrorMessage(error, 'Hata')).toBe('Atama onayı doğrulanamadı.');
  });

  it.each([
    buildApiHttpError(body, 403),
    buildApiHttpError({ ...body, code: 'OTHER' }, 409),
    buildApiHttpError({ ...body, confirmation: '  ' }, 409),
    buildApiHttpError({ ...body, confirmation: 1 }, 409),
    buildApiHttpError({ code: body.code }, 409),
    buildApiHttpError(null, 409),
    new TypeError('Failed to fetch'),
    null,
  ])('yanlış durum, başka hata veya geçersiz teyitte tekrar yok (%#)', (error) => {
    expect(taskLeaveConfirmation(error, 'u1')).toBeNull();
  });

  it('atanan yoksa teyit döndürmez, diğer hata mesajlarını korur', () => {
    const error = buildApiHttpError(body, 409);
    expect(taskLeaveConfirmation(error)).toBeNull();
    expect(taskLeaveConfirmation(error, ' ')).toBeNull();
    expect(taskSaveErrorMessage(buildApiHttpError({ message: 'Başlık gerekli.' }, 400), 'Hata')).toBe('Başlık gerekli.');
  });
});
