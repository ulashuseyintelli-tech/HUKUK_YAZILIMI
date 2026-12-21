import { z } from 'zod';
import { api } from './api';

const count = z.number().int().nonnegative();
const scope = z.enum(['OFFICE', 'VISIBLE']);
const report = z.object({
  success: z.literal(true),
  meta: z.object({
    asOf: z.string().datetime({ offset: true }),
    taskScope: scope,
    caseScope: scope,
    unassignedTasks: count,
  }),
});

// Bağ veya görünürlük eksikse ölçü null kalır. Sıfır yalnız doğrulanmış sayımdır.
const measures = z.object({
  openTasks: count.nullable(),
  overdueTasks: count.nullable(),
  awaitingReview: count.nullable(),
  activeCases: count.nullable(),
});

const personelReport = report.extend({
  data: z.array(measures.extend({
    personel: z.string(),
    personelId: z.string(),
    ownerId: z.string().optional(),
    ownerType: z.enum(['LAWYER', 'STAFF', 'LEGACY_USER']).optional(),
    totalCases: count.nullable(),
    closedCases: count.nullable(),
  })),
});

const lawyerWorkload = report.extend({
  data: z.array(measures.extend({ id: z.string(), name: z.string(), surname: z.string() })),
});

export type PersonelReportResponse = z.infer<typeof personelReport>;
export type WorkloadMeta = z.infer<typeof report>['meta'];

export async function getPersonelWorkload() {
  return personelReport.parse(await api.getPersonelReport());
}

export async function getLawyerWorkload() {
  const res = await api.get<unknown>('/reports/lawyer-workload');
  return lawyerWorkload.parse(res.data);
}
