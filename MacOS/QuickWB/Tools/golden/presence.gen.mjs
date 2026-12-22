// The arithmetic of src/collab/presence.ts and the status texts of livestatus.ts on random input.
import './transformimports.mjs';
import './serverimports.mjs';
import { register } from 'node:module';
import { rng, writeFixture } from './lib.mjs';

// The page parts are not run: styles load as nothing.
const css = `export async function load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context);
}`;
register(`data:text/javascript,${encodeURIComponent(css)}`);

const P = await import('../../../../src/collab/presence.ts');
const L = await import('../../../../src/collab/livestatus.ts');
const T = await import('../../../../src/account/transfer.ts');

const rand = rng(77);
const int = (n) => Math.floor(rand() * n);
const pick = (l) => l[int(l.length)];
const num = (span) => (rand() - 0.5) * span;

const colors = Array.from({ length: 80 }, () => `#${int(0x1000000).toString(16).padStart(6, '0')}`).map((c) => [c, P.luminance(c), P.inkOn(c)]);

const cursors = Array.from({ length: 200 }, () => {
  const camera = { x: num(4000), y: num(4000), z: 0.05 + rand() * 6 };
  const vp = pick([{ w: 800, h: 600 }, { w: 1440, h: 900 }, { w: 12, h: 500 }, { w: 0, h: 0 }]);
  const p = { x: num(6000), y: num(6000) };
  return { camera, vp, p, place: P.placeCursor(p, camera, vp), round: P.roundWorld(p, camera.z) };
});

const shapes = Array.from({ length: 160 }, () => {
  const camera = { x: num(400), y: num(400), z: pick([0.1, 1, 2.5, 40, 1e6]) * (0.5 + rand()) };
  const vp = { w: 900, h: 700 };
  const els = Array.from({ length: 1 + int(4) }, (_, i) => ({ id: `e${i}`, x: num(900), y: num(900), w: rand() * 300, h: rand() * 200, rotation: rand() < 0.4 ? num(6) : 0 }));
  const ids = [...els.map((e) => e.id), 'gone'].sort(() => rand() - 0.5);
  const s = P.selectionShape(ids, (id) => els.find((e) => e.id === id), camera, vp);
  const outlines = s.d.split('Z').filter(Boolean).map((d) => {
    const n = d.match(/-?\d+(\.\d+)?/g).map(Number);
    return d.includes('H') ? [n[0], n[1], n[2], n[1], n[2], n[3], n[4], n[3]] : n;
  });
  return { camera, els, ids, outlines, anchor: s.anchor };
});

const motions = Array.from({ length: 40 }, () => {
  const m = new P.CursorMotion();
  let t = 1000;
  const steps = Array.from({ length: 25 }, () => {
    t += pick([5, 40, 66, 80, 119, 121, 900]);
    const to = rand() < 0.55 ? (rand() < 0.12 ? null : { x: int(100), y: int(100) }) : undefined;
    const smooth = rand() < 0.9;
    if (to !== undefined) m.update(to, t, smooth);
    return { t, ...(to !== undefined ? { to, smooth } : {}), at: m.position(t), moving: m.moving(t), moved: Number.isFinite(m.lastMoved) ? m.lastMoved : null };
  });
  return steps;
});

const statuses = [];
for (const status of ['saved', 'saving', 'retrying', 'signedout', 'conflict', 'gone', 'toolarge', 'failed'])
  for (const message of ['', 'Cannot reach the server.', 'Too many attempts.', 'NO CONNECTION here', 'network'])
    for (const mayEdit of [true, false]) for (const unsaved of [true, false]) {
      const state = { status, message, mayEdit, unsaved };
      statuses.push({ state, view: L.liveStatusView(state) });
    }

const names = ['  Plan  ', '', '\u202Eevil\u202C', 'a\nb', '\uFEFF x \u00a0', 'x'.repeat(300), '\u{1F600}'.repeat(150)].flatMap((n) => [
  { name: n, suffix: '', out: T.boardName(n) },
  { name: n, suffix: ' (copy)', out: T.boardName(n, ' (copy)') },
]);

writeFixture('presence', { colors, cursors, shapes, motions, statuses, names });
