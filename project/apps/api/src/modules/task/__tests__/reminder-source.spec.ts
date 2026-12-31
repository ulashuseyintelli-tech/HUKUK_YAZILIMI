import { externalCaseTaskSource, isTaskOfThirdParty, newTaskKey, noticeTaskLead, noticeTaskTitle, thirdPartyTaskSource } from "../reminder-source";

/** 89 görevinin üçüncü kişiye bağlanması (D05-Y1, D05-Y4). Kişiler sentetiktir. */
describe("89 görevi hangi üçüncü kişinin", () => {
  const party = { id: "tp-1", name: "Sentetik Finans", debtorName: "Sentetik Borçlu" };
  const others = ["Sentetik Finans Katılım", "Sentetik Öteki Banka"];
  const task = (title: string, over: object = {}) => ({ title, description: null as string | null, dedupeKey: null as string | null, ...over });
  const is = (title: string, over: object = {}, names = others) => isTaskOfThirdParty(task(title, over), party, names);

  it("kaynağı yazılı görevde ad değil kaynak belirler", () => {
    const title = noticeTaskTitle("89/2", party.name);
    expect(is(title, { dedupeKey: newTaskKey(thirdPartyTaskSource("tp-1") + "89_2:") })).toBe(true);
    expect(is(title, { dedupeKey: newTaskKey(thirdPartyTaskSource("tp-2") + "89_2:") })).toBe(false);
    expect(is(title, { dedupeKey: newTaskKey(thirdPartyTaskSource("tp-10") + "89_2:") })).toBe(false);
    expect(is("Eski ad", { dedupeKey: newTaskKey(thirdPartyTaskSource("tp-1") + "89_2:") })).toBe(true);
    expect(is("Alacak Haczi Takip - 2026/1", { dedupeKey: newTaskKey(externalCaseTaskSource("ec-1")) })).toBe(false);
  });

  it("kaynağı yazılmamış görevde adın tamamına bakılır; aynı ad iki borçluda varsa açıklamadaki borçlu ayırır", () => {
    const title = noticeTaskTitle("89/2", party.name);
    expect([is(title), is(noticeTaskTitle("89/2", others[0]))]).toEqual([true, false]);
    const of = (debtor: string) => ({ description: `${noticeTaskLead("2026/1", debtor, party.name)}89/2 haciz ihbarnamesi gönderilmeli.` });
    const same = [...others, party.name];
    expect([is(title, of("Sentetik Borçlu"), same), is(title, of("Sentetik İkinci Borçlu"), same), is(title, {}, same)]).toEqual([true, false, true]);
  });

  it("elle yazılmış başlıkta uzun ad kısa adın yerine geçmez; adsız 89 görevi bağlı sayılır", () => {
    expect(is("Sentetik Finans ile görüş")).toBe(true);
    expect(is("Sentetik Finans Katılım ile görüş")).toBe(false);
    expect(is("Sentetik Finans Katılım ve Sentetik Finans listesi")).toBe(true);
    expect(is("89/2 süresini kontrol et")).toBe(true);
    expect(is("89/2 süresi: Sentetik Öteki Banka")).toBe(false);
    expect(is("Sentetik haciz talebi")).toBe(false);
  });
});
