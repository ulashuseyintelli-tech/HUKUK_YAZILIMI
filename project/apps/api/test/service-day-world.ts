import { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { ServiceOccurrenceRecordedConsumerService } from "../src/modules/tebligat/service-occurrence/service-occurrence-recorded.consumer";
import { scopeHttp, ScopeWorld } from "./p3-scope-world";

type Fields = Record<string, unknown>;
export const utcDay = (value: string) => new Date(`${value}T00:00:00.000Z`);
export const isoDay = (value: Date | null | undefined) => value?.toISOString().slice(0, 10) ?? null;

let sequence = 0;
/** R06g tebliğ günü testlerinin dünyası: kendi dosyası, tek borçlusu, bilinen ve MERNİS adresi. Bütün veri sentetiktir. */
export async function createServiceDayWorld(db: PrismaClient, app: INestApplication, w: ScopeWorld, over: { file?: Fields; card?: Fields } = {}) {
  const http = scopeHttp(() => app);
  const no = `${++sequence}-${w.suffix}`;
  const { clientId } = await db.case.findUniqueOrThrow({ where: { id: w.c.c4 } });
  const file = await db.case.create({
    data: {
      tenantId: w.tA, clientId, fileNumber: `R06G-${no}`, type: "GENERAL_EXECUTION", proceedingType: "GENERAL_EXECUTION",
      caseStatus: "DERDEST", status: "ACTIVE", isAutoMode: false, workflowStage: "PAYMENT_ORDER", ...over.file,
    } as never,
  });
  const debtor = await db.debtor.create({ data: { tenantId: w.tA, type: "INDIVIDUAL", name: `Sentetik Borçlu ${no}` } });
  const caseDebtor = await db.caseDebtor.create({ data: { caseId: file.id, debtorId: debtor.id, ...over.card } as never });
  const mernis = await db.debtorAddress.create({
    data: {
      debtorId: debtor.id, street: `Sentetik Sk. ${no}`, city: "Ankara", type: "MERNIS", source: "MERNIS",
      tk21_2Eligibility: "APPLICABLE", eligibilityBasis: "Sentetik gerekçe", eligibilityDecidedAt: utcDay("2026-07-01"),
    } as never,
  });
  const send = async (fields: Fields = {}) =>
    (await db.tebligat.create({
      data: {
        tenantId: w.tA, caseId: file.id, caseDebtorId: caseDebtor.id, tebligatType: "ODEME_EMRI", addressType: "BILINEN",
        addressText: "Sentetik Bilinen Sk. 1, Ankara", recipientName: "Sentetik Borçlu", channel: "PTT", status: "GONDERILDI", ...fields,
      } as never,
    })).id;
  const toMernis = { addressType: "MERNIS", addressId: mernis.id, addressText: `${mernis.street}, Ankara` };
  const result = (id: string, body: object) => http.post(w.u.link, `/tebligat/${id}/ptt-result`, body);
  const correct = (id: string, body: object, user = w.u.link) => http.post(user, `/tebligat/${id}/service-date`, body);
  /** Elektronik tebligat sonucunu yalnız görevli avukat yazar (soru 26/A): `w.u.link` bu dosyaya avukat olarak atanır. */
  const assignLawyer = async () => {
    const lawyer = await db.lawyer.findFirstOrThrow({ where: { userId: w.u.link } });
    const base = await db.caseLawyer.findFirstOrThrow({ where: { caseId: w.c.c4, lawyerId: lawyer.id } });
    await db.caseLawyer.create({ data: { caseId: file.id, lawyerId: lawyer.id, role: base.role } });
  };
  const cardPath = `/debtors/case/${file.id}/${caseDebtor.id}`;
  /** Son olgu kaydının olayını süre tüketicisine işletir. */
  const consume = async () => {
    const entry = await db.icrabotTimelineEntry.findFirstOrThrow({ where: { tenantId: w.tA, caseId: file.id, type: "SERVICE_OCCURRENCE_RECORDED" }, orderBy: { createdAt: "desc" } });
    await app.get(ServiceOccurrenceRecordedConsumerService).handle({ timelineEntryId: entry.id }, file.id, { actionId: "a", tenantId: w.tA, actionType: "t" } as never);
  };
  return {
    caseId: file.id, debtorId: debtor.id, caseDebtorId: caseDebtor.id, cardPath, toMernis, assignLawyer, send, result, correct, consume,
    row: (id: string) => db.tebligat.findUniqueOrThrow({ where: { id } }),
    card: async () => (await http.get(w.u.link, cardPath)).body,
    debtorRow: async () => (await http.get(w.u.link, `/debtors/case/${file.id}`)).body.items[0],
    listed: async (id: string) => (await http.get(w.u.link, `/tebligat/case/${file.id}`)).body.find((row: { id: string }) => row.id === id),
    stored: () => db.caseDebtor.findUniqueOrThrow({ where: { id: caseDebtor.id } }),
    occurrences: (id: string) => db.serviceOccurrence.findMany({ where: { sourceTebligatId: id }, orderBy: { recordedAt: "asc" } }),
    deadline: (id: string) => db.legalDeadlineSnapshot.findFirst({ where: { sourceTebligatId: id, status: "ACTIVE" } }),
    deadlines: (id: string) => db.legalDeadlineSnapshot.findMany({ where: { sourceTebligatId: id }, orderBy: { calculatedAt: "asc" } }),
    tasks: () => db.task.findMany({ where: { caseId: file.id }, orderBy: { createdAt: "asc" } }),
    history: () => db.serviceHistory.findMany({ where: { caseDebtorId: caseDebtor.id }, orderBy: { createdAt: "asc" } }),
  };
}
