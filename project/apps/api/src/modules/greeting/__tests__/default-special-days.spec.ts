import { businessCalendarNotice } from "../business-calendar";
import { DEFAULT_SPECIAL_DAYS } from "../default-special-days";
import { GreetingService } from "../greeting.service";

/** R06d 32/a: 2025 dinî bayram günleri gerçek tarihleriyle ve bütün günleriyle yüklenir. 2026 ve sonrası eklenmez (onay bekler). */
const religious = DEFAULT_SPECIAL_DAYS.filter((day) => day.type === "RELIGIOUS");
const EXPECTED = ["2025-3-30", "2025-3-31", "2025-4-1", "2025-6-6", "2025-6-7", "2025-6-8", "2025-6-9"];

const load = async (present: { name: string; sendGreeting?: boolean }[]) => {
  const rows: any[] = present.map((row) => ({ tenantId: "t1", ...row }));
  const specialDay = {
    findMany: async ({ where }: any) => rows.filter((row) => row.tenantId === where.tenantId),
    findFirst: async ({ where }: any) => rows.find((row) => row.tenantId === where.tenantId && row.name === where.name) ?? null,
    create: async ({ data }: any) => void rows.push(data),
  };
  const service = Object.assign(Object.create(GreetingService.prototype), { prisma: { specialDay } }) as GreetingService;
  await service.createDefaultSpecialDays("t1");
  return { rows, service };
};

describe("varsayılan özel günler", () => {
  it("2025 Ramazan 30 Mart–1 Nisan, Kurban 6–9 Haziran; başka yıl yok, adlar ayrı", () => {
    expect(religious.map((day) => `${day.year}-${day.month}-${day.day}`)).toEqual(EXPECTED);
    expect(religious.every((day) => day.isVariable)).toBe(true);
    expect(new Set(DEFAULT_SPECIAL_DAYS.map((day) => day.name)).size).toBe(DEFAULT_SPECIAL_DAYS.length);
  });

  it("2025 takvimi tamdır; 2026 için 'takvim eksik' bildirimi sürer", () => {
    const years = (from: string, to: string) => businessCalendarNotice(new Date(from), new Date(to), religious).missingYears;
    expect(years("2025-02-01T09:00:00Z", "2025-07-01T09:00:00Z")).toEqual([]);
    expect(years("2025-12-01T09:00:00Z", "2026-02-01T09:00:00Z")).toEqual([2026]);
  });

  it("boş büroya yedi gün de yüklenir, ikinci yükleme çoğaltmaz; tebrik yalnız bayramın ilk gününde açıktır", async () => {
    const { rows, service } = await load([]);
    expect(rows).toHaveLength(DEFAULT_SPECIAL_DAYS.length);
    const greeted = rows.filter((row) => row.type === "RELIGIOUS" && row.sendGreeting !== false);
    expect(greeted.map((row) => [row.name, row.month, row.day])).toEqual([["Ramazan Bayramı", 3, 30], ["Kurban Bayramı", 6, 6]]);
    await service.createDefaultSpecialDays("t1");
    expect(rows).toHaveLength(DEFAULT_SPECIAL_DAYS.length);
  });

  it("bayramı eski tarihle yüklenmiş büroda öteki günler eklenmez: yanlış satırla sayı tamamlanıp uyarı susmaz", async () => {
    const { rows } = await load([{ name: "Ramazan Bayramı" }]);
    expect(rows.map((row) => row.name).filter((name) => name.startsWith("Ramazan"))).toEqual(["Ramazan Bayramı"]);
    expect(rows.filter((row) => row.name.startsWith("Kurban"))).toHaveLength(4);
  });
});
