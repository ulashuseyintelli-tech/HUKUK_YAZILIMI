import { describe, it, expect } from 'vitest';
import { CASE_TASK_AWAITING_REVIEW_TEXT, CASE_TASK_DECK_TYPE, taskRowToDeckTask, taskRowsFromListResponse } from '../case-task-deck';

/**
 * F03-B2 — dosyaya bağlı Task satırı → "Yapılacaklar" görevi (saf dönüştürücü).
 * stable key: lib/case-task-deck.ts
 */
describe('taskRowToDeckTask', () => {
  it('eksik veya eşleşmeyen atanan adını kimlikten türetmez, yalnız açık atamasız durumu etiketler', () => {
    const row = { id: 't1', title: 'Görev', status: 'PENDING' };
    expect(taskRowToDeckTask({ ...row, assigneeId: null })?.assigneeLabel).toBe('Atanmamış');
    expect(taskRowToDeckTask({ ...row, assigneeId: null, assignee: null, assigneeRestricted: true })?.assigneeLabel)
      .toBe('Atanan bilgisi görüntülenemiyor');
    expect(taskRowToDeckTask({ ...row, assigneeId: 'u2', assignee: { id: 'u2', name: 'Gizli', surname: 'Kişi' }, assigneeRestricted: true })?.assigneeLabel)
      .toBe('Atanan bilgisi görüntülenemiyor');
    expect(taskRowToDeckTask({ ...row, assigneeId: 'u2', assignee: null })?.assigneeLabel).toBe('Atanan bilgisi görüntülenemiyor');
    expect(taskRowToDeckTask({ ...row, assigneeId: 'u2', assignee: { id: 'u3', name: 'Başka', surname: 'Kişi' } })?.assigneeLabel).toBe('Atanan bilgisi görüntülenemiyor');
    expect(taskRowToDeckTask({ ...row, assigneeId: 'u2', assignee: { id: 'u2', name: 'Duru', surname: 'Deneme' } })?.assigneeLabel).toBe('Duru Deneme');
  });

  it('açık durumlar "BEKLIYOR", tamamlanan "YAPILDI", iptal "IPTAL"; tür TASK; kategori süreye bağlı', () => {
    const base = { id: 't1', title: 'Sentetik görev', createdById: 'u1' };
    expect(taskRowToDeckTask({ ...base, status: 'PENDING' })).toMatchObject({ id: 't1', status: 'BEKLIYOR', taskType: CASE_TASK_DECK_TYPE, category: 'SURE_BAGLI', source: 'MANUEL' });
    expect(taskRowToDeckTask({ ...base, status: 'IN_PROGRESS' })?.status).toBe('BEKLIYOR');
    expect(taskRowToDeckTask({ ...base, status: 'COMPLETED' })?.status).toBe('YAPILDI');
    expect(taskRowToDeckTask({ ...base, status: 'CANCELLED' })?.status).toBe('IPTAL');
  });

  it('bilinmeyen durum bekleyen iş SAYILMAZ: satır listeye girmez', () => {
    expect(taskRowToDeckTask({ id: 't1', title: 'x', status: 'REVIEW' })).toBeNull();
    expect(taskRowToDeckTask({ id: '', title: 'x', status: 'PENDING' })).toBeNull();
  });

  it('öncelik: ACİL ve YÜKSEK → HIGH; bilinmeyen / boş → MEDIUM; oluşturanı olmayan satır sistem kaynağıdır', () => {
    const row = { id: 't1', title: 'x', status: 'PENDING' };
    expect(taskRowToDeckTask({ ...row, priority: 'URGENT' })?.priority).toBe('HIGH');
    expect(taskRowToDeckTask({ ...row, priority: 'HIGH' })?.priority).toBe('HIGH');
    expect(taskRowToDeckTask({ ...row, priority: 'LOW' })?.priority).toBe('LOW');
    expect(taskRowToDeckTask({ ...row, priority: null })?.priority).toBe('MEDIUM');
    expect(taskRowToDeckTask(row)?.source).toBe('SISTEM');
  });

  it('öncelik ETİKETİ indirgenmez: Yüksek görev "Acil" diye adlandırılmaz (Görevler ekranındaki adlar)', () => {
    const row = { id: 't1', title: 'x', status: 'PENDING' };
    expect(taskRowToDeckTask({ ...row, priority: 'URGENT' })?.priorityLabel).toBe('Acil');
    expect(taskRowToDeckTask({ ...row, priority: 'HIGH' })?.priorityLabel).toBe('Yüksek');
    expect(taskRowToDeckTask({ ...row, priority: 'MEDIUM' })?.priorityLabel).toBe('Orta');
    expect(taskRowToDeckTask({ ...row, priority: 'LOW' })?.priorityLabel).toBe('Düşük');
    expect(taskRowToDeckTask({ ...row, priority: undefined })?.priorityLabel).toBe('Orta');
  });

  it('bağlı veri saklıysa görev başlığı ve açıklama nötr kalır', () => {
    const task = taskRowToDeckTask({ id: 't', status: 'PENDING', title: 'Eski ad', description: 'Özel', scopeRestricted: true });
    expect(task?.title).toBe('Kapsamı sınırlı görev');
    expect(task?.description).toBeUndefined();
  });

  it('son tarih ve açıklama aynen taşınır; null alan tanımsız olur', () => {
    const t = taskRowToDeckTask({ id: 't1', title: 'x', status: 'PENDING', dueDate: '2026-12-01T00:00:00.000Z', description: null });
    expect(t?.dueDate).toBe('2026-12-01T00:00:00.000Z');
    expect(t?.description).toBeUndefined();
  });
});

describe('taskRowsFromListResponse', () => {
  const scope = { tenantId: 't1', caseId: 'c1', status: 'PENDING' as const, page: 1 };
  const row = { id: 'task1', tenantId: 't1', caseId: 'c1', case: { id: 'c1' }, status: 'PENDING', title: 'Örnek' };
  const meta = { total: 1, page: 1, limit: 100, totalPages: 1 };

  it('boş başlık geçerli diğer görevleri gizlemez', () => {
    const data = [row, { ...row, id: 'task2', title: '' }];
    const result = taskRowsFromListResponse({ data, meta: { ...meta, total: 2 } }, scope);
    expect(result?.rows.map(item => taskRowToDeckTask(item)?.title)).toEqual(['Örnek', 'Başlıksız görev']);
  });

  it('yetkili sayfa ve gerçek boş sayfa ayrılır', () => {
    expect(taskRowsFromListResponse({ data: [row], meta }, scope)).toMatchObject({ rows: [{ id: 'task1' }], totalPages: 1 });
    expect(taskRowsFromListResponse({ data: [], meta: { ...meta, total: 0, totalPages: 0 } }, scope))
      .toEqual({ rows: [], totalPages: 0 });
  });

  it('bozuk zarf, çelişkili sayfa ve hatalı satırları reddeder', () => {
    for (const value of [
      { data: [row, row], meta: { ...meta, total: 2 } },
      [], null, { data: [row] }, { meta }, { data: null, meta }, { data: [], meta },
      { data: [null], meta }, { data: [{ id: 'task1' }], meta },
      { data: [row], meta: { ...meta, page: 2 } }, { data: [row], meta: { ...meta, totalPages: '1' } },
      { data: [row], meta: { ...meta, totalPages: 0 } }, { data: [row], meta: { ...meta, total: 2 } },
    ]) expect(taskRowsFromListResponse(value, scope)).toBeNull();
  });

  it.each([
    { tenantId: 'foreign' }, { caseId: null }, { caseId: 'c2' }, { case: { id: 'c2' } },
    { status: 'IN_PROGRESS' }, { status: 'UNKNOWN' }, { title: {} }, { id: '' },
  ])('kapsam veya satır sözleşmesi eşleşmeyen görev reddedilir %j', patch => {
    expect(taskRowsFromListResponse({ data: [{ ...row, ...patch }], meta }, scope)).toBeNull();
  });
});

// F03-C: "kontrolde" ayri bir sunucu durumu degildir (IN_PROGRESS + reviewStatus AWAITING).
describe('taskRowToDeckTask — F03-C kontrol', () => {
  const base = { id: 't1', title: 'Sentetik görev', priority: 'MEDIUM', createdById: 'u1' };

  it('kontrolde bekleyen görev açık iştir ama pasiftir: tamamlama eylemi yerine neden yazılır', () => {
    const task = taskRowToDeckTask({ ...base, status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'AWAITING' });
    expect(task?.status).toBe('BEKLIYOR');
    expect(task?.passiveText).toBe(CASE_TASK_AWAITING_REVIEW_TEXT);
    expect(task?.reviewRequired).toBe(true);
  });

  it('kontrolde olmayan görev pasif değildir (işaretli, revizyon istenmiş ya da bayat AWAITING)', () => {
    expect(taskRowToDeckTask({ ...base, status: 'PENDING', reviewRequired: true, reviewStatus: null })).toMatchObject({ reviewRequired: true });
    expect(taskRowToDeckTask({ ...base, status: 'PENDING', reviewRequired: true, reviewStatus: null })?.passiveText).toBeUndefined();
    expect(taskRowToDeckTask({ ...base, status: 'IN_PROGRESS', reviewRequired: true, reviewStatus: 'REVISION_REQUESTED' })?.passiveText).toBeUndefined();
    expect(taskRowToDeckTask({ ...base, status: 'PENDING', reviewStatus: 'AWAITING' })?.passiveText).toBeUndefined();
    expect(taskRowToDeckTask({ ...base, status: 'PENDING' })).not.toHaveProperty('reviewRequired');
  });
});
