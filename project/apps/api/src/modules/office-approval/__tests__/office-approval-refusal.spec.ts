import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { OFFICE_APPROVAL_REFUSAL_CODES, approvalRefusal, approvalRequestNotFound, withTargetRefusalCode } from '../office-approval-refusal';

/** FINAL R03 / K-EK-11 (S04-B1) — ret gövdesi sözleşmesi ve "kodsuz ret kalmadı" denetimi. */
describe('onay ve devir retleri — makine okunur neden kodu', () => {
  const kinds = [
    [400, BadRequestException, 'Bad Request'], [403, ForbiddenException, 'Forbidden'],
    [404, NotFoundException, 'Not Found'], [409, ConflictException, 'Conflict'],
  ] as const;

  it.each(kinds)('%s: sınıf, durum ve ileti kodsuz retle aynıdır; yalnız code eklenir', (status, Exception, error) => {
    const refusal = approvalRefusal(status, 'OFFICE_APPROVAL_STATUS_CONFLICT', 'Neden.');
    const plain = new Exception('Neden.');
    expect(refusal).toBeInstanceOf(Exception);
    expect([refusal.getStatus(), refusal.message]).toEqual([plain.getStatus(), plain.message]);
    expect(refusal.getResponse()).toEqual({ ...(plain.getResponse() as object), code: 'OFFICE_APPROVAL_STATUS_CONFLICT' });
    expect(refusal.getResponse()).toMatchObject({ statusCode: status, error });
  });

  it('bulunamayan talep kod taşımaz: başka modülün gizli kayıt için verdiği düz 404 ile birebir aynıdır', () => {
    const notFound = approvalRequestNotFound();
    expect(notFound).toBeInstanceOf(NotFoundException);
    expect(notFound.getResponse()).toEqual(new NotFoundException('Onay talebi bulunamadı.').getResponse());
    expect(OFFICE_APPROVAL_REFUSAL_CODES).not.toContain('OFFICE_APPROVAL_NOT_FOUND');
  });

  it('kodlar benzersizdir', () => {
    expect(new Set(OFFICE_APPROVAL_REFUSAL_CODES).size).toBe(OFFICE_APPROVAL_REFUSAL_CODES.length);
  });

  it.each(kinds)('%s: hedef kaydın kodsuz reddi karar yüzeyinin koduyla döner; sınıf, durum ve ileti korunur', (status, Exception, error) => {
    const coded = withTargetRefusalCode(new Exception('Hedef değişti.')) as HttpException;
    expect(coded).toBeInstanceOf(Exception);
    expect(coded.getResponse()).toEqual({ statusCode: status, error, code: 'OFFICE_APPROVAL_TARGET_CONFLICT', message: 'Hedef değişti.' });
  });

  it('kodlu ret, sunucu hatası ve HTTP reddi olmayan hata aynen geçer', () => {
    for (const error of [
      new ConflictException({ code: 'CLAIM_ITEM_APPROVAL_STALE', message: 'x' }),
      new ServiceUnavailableException('x'), new Error('x'), 'x', undefined,
    ]) expect(withTargetRefusalCode(error)).toBe(error);
  });

  it('karar, geri çekme, onay okuma ve devir dosyalarında kodsuz ret kalmadı', () => {
    const codeless = (file: string) => {
      const source = readFileSync(join(__dirname, '..', file), 'utf8');
      return [...source.matchAll(/new (?:BadRequest|Forbidden|NotFound|Conflict)Exception\(\s*(?!\{)([^)]*)/g)].map(([, text]) => text.trim());
    };
    for (const file of [
      'approval-delegation-management.service.ts', 'approval-delegation-policy.ts', 'office-approval.controller.ts',
      'client-payout-approval.policy.ts', 'client-financial-disclosure-approval.policy.ts',
    ]) expect([file, codeless(file)]).toEqual([file, []]);
    // Kalanlar karar / devir reddi değildir: onaylı işin YÜRÜTME işaretleyicileri (markExecution*, retry claim).
    expect(codeless('office-approval.service.ts').map((text) => text.slice(0, 22))).toEqual([
      "'Yalnız APPROVED/APPRO", "'Yürütme zaten talep e", "'Yalnız APPROVED/APPRO", "'Retry claim alınamadı", "'Yalnız APPROVED/APPRO", "'Yürütme zaten sonlanm",
    ]);
  });
});
