/** @jest-environment node */
import 'reflect-metadata';
import { CanActivate, ExecutionContext, HttpException, Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import * as boundary from '../../../common/f03-boundary';
import { readOnlyRefusal } from '../../../common/f03-read.guard';
import { roleRefusedException } from '../../../common/f03-role-refusal';
import { ClientFinancialDisclosureController } from '../client-financial-disclosure.controller';

jest.mock('../../../common/f03-boundary', () => ({ ...jest.requireActual('../../../common/f03-boundary'), limited: true }));

/** F09 Y-33 — kısıtlı profilde mali bildirim uçlarının 403'ü, F biçimiyle aynı: kod ve okunur ileti. */
const guards = (Reflect.getMetadata(GUARDS_METADATA, ClientFinancialDisclosureController) as Type<CanActivate>[])
  .filter(guard => guard.name === 'FinancialDisclosureAccessGuard');
const refusal = () => {
  try {
    new guards[0]().canActivate({} as ExecutionContext);
  } catch (error) { return error as HttpException; }
  return null;
};

describe('F09 Y-33 — kısıtlı profilde mali bildirim reddi', () => {
  it('koruma sınıf düzeyinde, bir kez bağlıdır (okuma ve yazma uçlarının hepsi)', () => expect(guards).toHaveLength(1));

  it('403 kod ve ileti taşır; ileti bölümün kapalı olduğunu ve ne yapılacağını söyler', () => {
    const error = refusal()!;
    expect(error.getStatus()).toBe(403);
    expect(error.getResponse()).toEqual({
      code: 'F03_READ_ONLY', message: 'Bu bölüm bu kurulumda kapalı. Gerekiyorsa sistem yöneticinize başvurun.',
    });
  });

  it('gövdenin biçimi F03_READ_ONLY ve F03_ROLE_DENIED redleriyle aynıdır', () => {
    for (const other of [readOnlyRefusal(), roleRefusedException()]) {
      expect(Object.keys(refusal()!.getResponse() as object).sort()).toEqual(Object.keys(other.getResponse() as object).sort());
    }
  });

  it('standart profilde ret yoktur', () => {
    try {
      Object.assign(boundary, { limited: false });
      expect(refusal()).toBeNull();
    } finally { Object.assign(boundary, { limited: true }); }
  });
});
