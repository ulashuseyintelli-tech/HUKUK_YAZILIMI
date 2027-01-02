import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

/**
 * Owner kararı 27.12.2026, soru 10-C: tebliğ ve itiraz yalnız elle izlenir, dosya programda kesinleşmez. Dosya aşamasını yazan
 * dosyaların kapalı listesi: her yazan ya kesinleşme hedefini reddeder, ya yalnız sabit bir ön aşama yazar, ya da uygulamaya
 * bağlı değildir. Yeni bir yazan eklenirse bu test düşer.
 */
const SRC = resolve(__dirname, '../../..');
const sources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.includes('__tests__'))
  .map((f) => ({ file: relative(SRC, join(SRC, f)).split(sep).join('/'), text: readFileSync(join(SRC, f), 'utf8') }));
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const read = (file: string) => code(sources.find((s) => s.file === file)!.text);

/** `case.update…({ … data: { … workflowStage …` ya da alanı adıyla kopyalayan yazım. */
const writesStage = (text: string) =>
  [...code(text).matchAll(/\bcase\.(?:update|updateMany|upsert)\(/g)].some(({ index }) => {
    const call = code(text).slice(index, index + 700);
    const data = call.indexOf('data');
    return data >= 0 && /workflowStage\s*:/.test(call.slice(data));
  }) || /\[[^\]]*'workflowStage'[^\]]*\]\.includes\(key\)/.test(code(text));

describe('10-C — dosya programda kesinleşmez (kapalı yazan listesi)', () => {
  it('dosya aşamasını yazan dosyalar yalnız bunlardır', () => {
    expect(sources.filter((s) => writesStage(s.text)).map((s) => s.file).sort()).toEqual([
      'modules/automation/workflow-engine.service.ts',
      'modules/icrabot/icrabot.service.ts',
      'modules/icrabot/task-orchestrator.service.ts',
      'modules/policy-engine/state-machine/state-machine.service.ts',
      'modules/scheduler/scheduler.service.ts',
    ]);
  });

  it('otomasyon ve politika motoru her yazımdan önce kesinleşme hedefini denetler; zamanlanmış iş yalnız ödeme emri aşaması yazar', () => {
    const engine = read('modules/automation/workflow-engine.service.ts');
    const yazim = engine.match(/data: \{ workflowStage: newStage \}/g) ?? [];
    expect(yazim.length).toBeGreaterThan(0);
    expect(engine.match(/if \(needsObjectionReview\(newStage\)\) throw/g)).toHaveLength(yazim.length);
    expect(read('modules/policy-engine/state-machine/state-machine.service.ts')).toMatch(/needsObjectionReview\(transitionResult\.targetState\)/);
    const scheduler = read('modules/scheduler/scheduler.service.ts');
    const data = [...scheduler.matchAll(/data: \{([^}]*)\}/g)].map((m) => m[1]).filter((d) => d.includes('workflowStage'));
    expect(data.map((d) => d.match(/workflowStage: ([^,\n]+)/)![1])).toEqual(["'PAYMENT_ORDER'"]);
  });

  it('itiraz denetimi olmadan kesinleşme yazan icrabot uygulamaya bağlı değildir', () => {
    expect(sources.filter((s) => !s.file.startsWith('modules/icrabot/') && /\bIcrabotModule\b|\bIcrabotService\b|\bTaskOrchestratorService\b/.test(code(s.text))).map((s) => s.file)).toEqual([]);
  });

  it('dosya düzenleme gövdesi aşama alanı taşımaz', () => {
    expect(sources.filter((s) => s.file.startsWith('modules/case/dto/') && /workflowStage/.test(code(s.text))).map((s) => s.file)).toEqual([]);
  });
});
