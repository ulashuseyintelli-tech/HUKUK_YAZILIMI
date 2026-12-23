import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuickActions } from '../quick-actions';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
afterEach(() => cleanup());

/** FINAL-R03 Z-24 (Y-41) — her sayfada duran "Hızlı İşlemler" düğmesi açık pencerenin üstüne çıkıp düğmelerini örtmez. */
const zOf = (classes: string) => { const found = /(?:^|\s)z-\[?(\d+)\]?/.exec(classes); return found ? Number(found[1]) : null; };
const buttonLayer = () => zOf(screen.getByTitle('Hızlı İşlemler').parentElement!.className)!;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? (entry.name === '__tests__' ? [] : sources(join(dir, entry.name))) : entry.name.endsWith('.tsx') ? [join(dir, entry.name)] : []);
}
/** Pencere / çekmece perdeleri: tüm ekranı kaplayan, katmanı yazılı ve görünür (zeminli, ortalanmış ya da `dialog`) öğeler. */
const windows = () => sources(resolve(__dirname, '../..')).flatMap((file) =>
  [...readFileSync(file, 'utf8').matchAll(/<\w+[^<>]*?className="([^"]*\bfixed inset-0\b[^"]*)"[^<>]*/g)]
    .filter(([tag, classes]) => /\bbg-black|\bflex\b/.test(classes) || tag.includes('role="dialog"'))
    .flatMap(([, classes]) => { const z = zOf(classes); return z === null ? [] : [{ file, z }]; }));

describe('Hızlı İşlemler düğmesinin katmanı', () => {
  it('kendi penceresi açıkken düğme pencerenin altındadır', () => {
    render(<QuickActions />);
    fireEvent.click(screen.getByTitle('Hızlı İşlemler'));
    const dialog = screen.getByText('Hızlı İşlemler').closest('.fixed')!;
    expect(buttonLayer()).toBeLessThan(zOf(dialog.className)!);
  });

  it('uygulamadaki her pencerenin ve üst çubuğun altındadır; sayfa içeriğinin (en çok z-20) üstünde kalır', () => {
    render(<QuickActions />);
    const layer = buttonLayer();
    const found = windows();
    expect(found.length).toBeGreaterThan(100);
    expect(found.filter(({ z }) => z <= layer)).toEqual([]);
    const header = readFileSync(resolve(__dirname, '../layout/header.tsx'), 'utf8');
    expect(layer).toBeLessThan(zOf(/<header className="([^"]*)"/.exec(header)![1])!);
    expect(layer).toBeGreaterThan(20);
  });
});
