import { BadRequestException } from '@nestjs/common';

export interface ExpensePaymentReversalInput {
  readonly reason: string;
  /** Dosyanın kayıtlı evrakı. Verilmezse istek etkisiyle birlikte reddedilir; onay talebi açılmaz (owner kararı 27.12.2026, soru 80). */
  readonly documentId?: string;
}

/** Client input is the correction reason and the evidence id; all financial coordinates are server-derived. */
export function expensePaymentReversalInput(body: unknown): ExpensePaymentReversalInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some(key => key !== 'reason' && key !== 'documentId')) {
    throw new BadRequestException('Yalnız ters kayıt gerekçesi ve dayanak evrak gönderilebilir');
  }
  const { reason, documentId } = body as { reason?: unknown; documentId?: unknown };
  if (typeof reason !== 'string' || reason.trim().length < 10) {
    throw new BadRequestException('Ters kayıt gerekçesi en az 10 karakter olmalıdır');
  }
  if (documentId !== undefined && (typeof documentId !== 'string' || !documentId.trim())) {
    throw new BadRequestException('Dayanak evrak seçimi geçersiz');
  }
  return { reason: reason.trim(), ...(documentId === undefined ? {} : { documentId: documentId.trim() }) };
}
