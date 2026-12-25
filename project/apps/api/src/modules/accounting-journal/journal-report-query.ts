import { BadRequestException } from '@nestjs/common';

/** Mizan ve geçiş hazırlığı uçlarının ortak sorgu süzgeci okuması. Red metinleri kullanıcıya görünür. */
export type QueryValue = string | string[] | undefined;

/** Tanınmayan süzgeç adı reddedilir: yok sayılırsa süzülmemiş toplam, süzülmüş gibi okunur. `ignored` adlar kabul edilir, kullanılmaz. */
export function assertKnownFilters(query: object, ignored: readonly string[], known: readonly string[]): void {
  const unknown = Object.keys(query).filter((key) => !known.includes(key) && !ignored.includes(key));
  if (unknown.length > 0) {
    throw new BadRequestException(`Tanınmayan süzgeç: ${unknown.join(', ')}. Kullanılabilecek süzgeçler: ${known.join(', ')}.`);
  }
}

export function queryString(field: string, value: QueryValue): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new BadRequestException(`${field} yalnız bir kez verilebilir.`);
  }
  if (value.trim().length === 0) {
    throw new BadRequestException(`${field} boş bırakılamaz.`);
  }
  return value;
}

export function enumQuery<T extends string>(
  field: string,
  value: QueryValue,
  allowedValues: readonly T[],
): T | undefined {
  const candidate = queryString(field, value);
  if (candidate === undefined) return undefined;
  if (!allowedValues.includes(candidate as T)) {
    throw new BadRequestException(`${field} için geçerli değerler: ${allowedValues.join(', ')}.`);
  }
  return candidate as T;
}

export function dateQuery(field: 'postedFrom' | 'postedTo', value: QueryValue): string | undefined {
  const candidate = queryString(field, value);
  if (candidate === undefined) return undefined;

  const date = new Date(candidate);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestException(`${field} geçerli bir tarih olmalıdır (ör. 2026-06-30).`);
  }
  return date.toISOString();
}
