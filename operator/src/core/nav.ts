// Display navigation: hierarchy, back/forward history, alarm-to-display lookup, shift handover summary.
import type { AlarmDef, Display, HmiProject } from './model';
import { displayPath, shiftAt } from './model';
import type { Element } from './model';

/** Back/forward history of displays (like a browser). */
export class NavHistory {
  back: string[] = [];
  fwd: string[] = [];
  constructor(public current: string) {}
  go(id: string) { if (id === this.current) return; this.back.push(this.current); if (this.back.length > 50) this.back.shift(); this.fwd = []; this.current = id; }
  goBack(): string | undefined { const id = this.back.pop(); if (id === undefined) return; this.fwd.push(this.current); this.current = id; return id; }
  goFwd(): string | undefined { const id = this.fwd.pop(); if (id === undefined) return; this.back.push(this.current); this.current = id; return id; }
}

/** Child displays of a display (navigation menu); top-level displays for undefined. */
export function childDisplays(p: HmiProject, id?: string): Display[] {
  return p.displays.filter((d) => (d.kind ?? 'display') !== 'popup' && (d.parent || undefined) === id);
}

/** Displays that show the alarm's tag or object, the most specific (deepest in the hierarchy, fewest elements) first. */
export function displaysForAlarm(p: HmiProject, a: AlarmDef, bindingsOf: (e: Element) => string[]): Display[] {
  const tag = a.tag.toUpperCase();
  const obj = a.obj?.toUpperCase();
  const hits = p.displays.filter((d) => {
    if (obj && d.kind === 'group' && (d.objects ?? []).some((o) => o.toUpperCase() === obj)) return true;
    return d.elements.some((e) => (obj && String(e.p.obj ?? '').toUpperCase() === obj) || bindingsOf(e).some((t) => t.toUpperCase() === tag));
  });
  return hits.sort((x, y) => displayPath(p, y.id).length - displayPath(p, x.id).length || x.elements.length - y.elements.length);
}

/** Would setting `parent` as the parent of `id` make a loop? */
export function makesLoop(p: HmiProject, id: string, parent: string | undefined): boolean {
  let cur = parent;
  const seen = new Set<string>();
  while (cur) { if (cur === id || seen.has(cur)) return true; seen.add(cur); cur = p.displays.find((d) => d.id === cur)?.parent; }
  return false;
}

export { shiftAt };
