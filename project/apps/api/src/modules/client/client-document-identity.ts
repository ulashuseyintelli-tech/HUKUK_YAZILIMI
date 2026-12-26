import { maskIdentity } from '../../common/pii-mask.util';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuditService } from '../audit/audit.service';
import { effectiveClientIdentityColumns, effectiveClientIdentityNo, type ClientIdentityColumns } from './client-effective-identity';
import { isClientObjectInScope } from './client-object-scope';

export const CASE_DOCUMENT_CLIENT_IDENTITY_AUDIT_ACTION = 'CASE_DOCUMENT_CLIENT_IDENTITY_ACCESS';

/** Belgeyi isteyen ve belgenin ne olduğu. `actorUserId` yoksa numara maskelenir (varsayılan kapalı). */
export interface CaseDocumentIdentityAccess {
  actorUserId?: string | null;
  document: string;
  format: string;
}

interface CaseDocumentClient extends ClientIdentityColumns {
  id?: string;
  displayName?: string | null;
  name?: string | null;
  mersisNo?: string | null;
}

/** Belgenin bu müvekkil için bastığı numaralar (boş değerler sayılmaz). Not yalnız bunlardan biri maskelendiyse yazılır. */
type PrintedNumbers<T> = (client: T, index: number) => Array<string | null | undefined>;

const masked = (value?: string | null) => (value && value.trim() ? maskIdentity(value) : null);

/** Kurumda MERSİS numarası VKN'yi içerir; o da aynı kurala girer. */
const hasNumber = (client: CaseDocumentClient) => Boolean(effectiveClientIdentityNo(client) || client.mersisNo?.trim());

function maskClient<T extends CaseDocumentClient>(client: T): T {
  const { tckn, vkn } = effectiveClientIdentityColumns(client);
  return {
    ...client,
    tckn: masked(tckn),
    vkn: masked(vkn),
    identityNo: masked(effectiveClientIdentityNo(client)),
    mersisNo: masked(client.mersisNo),
  };
}

/**
 * Y-60 (owner kararı 16-A) — DOSYADAN üretilen belgelerde müvekkilin tam TCKN / VKN'si.
 *
 * Tam numara yalnız BELGESİ ÜRETİLEN dosyada görevli etkin kullanıcının belgesine yazılır (K16, `client-object-scope.ts`; VIEWER
 * dahil değildir). Müvekkilin başka bir dosyasında görevli olmak yetmez (R06b S24: talimat tercihi 26.12.2026, kesin onay ayrıca
 * alınacak). Dosyası henüz olmayan sihirbaz taslağının kuralı `draft-client-identity.service.ts` içindedir. Ötekiler belgeyi maskeli
 * numarayla alır ve belge nedenini söyler. Numarası olan her müvekkil için izin / ret denetim izine girer (izde numara yoktur);
 * iz yazılamazsa hata yayılır ve belge verilmez.
 *
 * Belge numaralardan yalnız bir kısmını basabilir (`printed`): maskeleme ve iz numarası olan her müvekkili kapsar, "maskeli yazıldı"
 * notu yalnız belgede gerçekten maskeli numarası duran müvekkili sayar.
 *
 * `access` verilmezse belge numara basmıyor demektir: satırlar maskeli döner, iz ve not oluşmaz.
 *
 * /// <remarks>
 * /// Çağrıldığı yerler:
 * /// - TemplateEngineService.getCaseData() (takip talebi, XML / UDF, karşılıksız çek şikâyeti)
 * /// - DocumentService.prepareDocumentData() / DocumentTemplateService.prepareVariablesFromCase()
 * /// - UyapXmlService.getCaseDataForExchange() / UyapCaseMapperService.mapCaseToTakipTalebi()
 * /// </remarks>
 */
export async function protectCaseDocumentClients<T extends CaseDocumentClient>(
  prisma: PrismaService,
  audit: AuditService,
  tenantId: string,
  caseId: string,
  clients: T[],
  printed: PrintedNumbers<T>,
  access?: CaseDocumentIdentityAccess,
): Promise<{ clients: T[]; notice?: string }> {
  const numbered = clients.filter(hasNumber);
  const actorUserId = access?.actorUserId;
  const allowed = new Set<string>();
  const ids = [...new Set(numbered.flatMap((client) => (client.id ? [client.id] : [])))];
  if (access && actorUserId && ids.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const clientId of ids) {
        const inScope = await isClientObjectInScope(tx, tenantId, actorUserId, clientId, caseId);
        const { tckn, vkn } = effectiveClientIdentityColumns(numbered.find((client) => client.id === clientId)!);
        await audit.logInTransaction(tx, {
          tenantId,
          userId: actorUserId,
          action: CASE_DOCUMENT_CLIENT_IDENTITY_AUDIT_ACTION,
          entityType: 'CLIENT',
          entityId: clientId,
          actorType: 'USER',
          decisionResult: inScope ? 'ALLOW' : 'DENY',
          metadata: { caseId, document: access.document, format: access.format, tckn: !!tckn, vkn: !!vkn },
        });
        if (inScope) allowed.add(clientId);
      }
    });
  }
  const isAllowed = (client: T) => !!client.id && allowed.has(client.id);
  const printsMasked = (client: T, index: number) => !isAllowed(client) && printed(client, index).some((value) => value?.trim());
  const denied = [...new Set(clients.filter(printsMasked).map((client) => client.displayName || client.name || 'Müvekkil'))];
  return {
    clients: clients.map((client) => (isAllowed(client) ? client : maskClient(client))),
    notice:
      access && denied.length > 0
        ? `Alacaklının T.C. kimlik / vergi numarası maskeli yazıldı. ${denied.map((name) => `${name}: bu müvekkilin tam kimlik numarasını görme yetkiniz yok.`).join(' ')}`
        : undefined,
  };
}

/** Notu XML yorumuna koyar: yorum içinde "--" ve sonda "-" geçersizdir. */
export const xmlCommentText = (text: string): string => ` ${text.replace(/-(?=-|$)/g, '- ')} `;
