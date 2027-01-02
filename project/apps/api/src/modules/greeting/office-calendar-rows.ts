import type { Prisma } from '@prisma/client';
import { businessHolidayQuery, type BusinessHolidayRow } from './business-calendar';

/**
 * Büronun etkin tatil satırları; takvim onayı ekranı onaya sunulacak içeriği buradan okur. Tarih üretmez.
 *
 * <remarks>Çağrıldığı yerler: OwnerConfirmationService.items (GET ve POST /owner-confirmations).</remarks>
 */
export const readOfficeCalendar = (db: Pick<Prisma.TransactionClient, 'specialDay'>, tenantId: string): Promise<BusinessHolidayRow[]> =>
  db.specialDay.findMany(businessHolidayQuery(tenantId));
