// node compare.mjs <web folder> <app folder> <seed...>: where the app first differs from the web page (Tools/parity/run.sh).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
const [webDir, appDir, ...seeds] = process.argv.slice(2);
const near = (a, b, tol) => Math.abs(a - b) <= tol;
function diffEl(a, b, z) {
  const out = [];
  if (a.type !== b.type) return [`type ${a.type} / ${b.type}`];
  const text = !!(a.text) || a.type === 'text';
  const px = (text ? 2.5 : a.type === 'path' ? 2 : 0.02) / z + Math.abs(a.x) * 1e-9 + (text ? (a.style.fontFamily === 'mono' ? 0.035 : 0.02) * a.w : 0);
  for (const k of ['x', 'y', 'w', 'h']) if (!near(a[k], b[k], px)) out.push(`${k} ${a[k]} / ${b[k]}`);
  if (!near(Math.cos(a.rotation), Math.cos(b.rotation), 2e-3) || !near(Math.sin(a.rotation), Math.sin(b.rotation), 2e-3)) out.push(`rotation ${a.rotation} / ${b.rotation}`);
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (['x', 'y', 'w', 'h', 'rotation', 'points', 'style', 'pressures', 'widths'].includes(k)) continue;
    if (typeof a[k] === 'number' && near(a[k], b[k], 1e-6 * Math.abs(a[k]) + 1e-9)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`${k} ${JSON.stringify(a[k])} / ${JSON.stringify(b[k])}`);
  }
  for (const k of new Set([...Object.keys(a.style), ...Object.keys(b.style)])) {
    const x = a.style[k], y = b.style[k];
    if (typeof x === 'number' && typeof y === 'number' ? !near(x, y, 1e-6 * Math.abs(x) + 1e-9) : x !== y) out.push(`style.${k} ${x} / ${y}`);
  }
  if (a.type === 'line' && a.points && b.points && (a.points.length !== b.points.length || a.points.some((v, i) => !near(v, b.points[i], px)))) out.push(`points ${a.points} / ${b.points}`);
  return out;
}
const files = appDir && existsSync(appDir) ? readdirSync(appDir) : [];
let bad = 0;
for (const seed of seeds) {
  const web = JSON.parse(readFileSync(`${webDir}/web-${seed}.json`)).steps;
  const f = files.find((n) => n.includes(`app-${seed}.json`));
  if (!f) { console.log(`seed ${seed}: the app has no answer`); bad++; continue; }
  const app = JSON.parse(readFileSync(`${appDir}/${f}`));
  let found = null;
  for (let i = 0; i < web.length && !found; i++) {
    const w = web[i].state, a = app[i];
    if (!a) { found = ['the app stopped']; }
    else if (a.error) found = [a.error];
    else {
      const out = [];
      for (const k of ['tool', 'locked', 'edit', 'undo', 'redo', 'mode']) if (JSON.stringify(w[k]) !== JSON.stringify(a[k])) out.push(`${k} ${JSON.stringify(w[k])} / ${JSON.stringify(a[k])}`);
      if (w.value !== null && w.value !== undefined) {
        if (w.value !== a.value) out.push(`typed ${JSON.stringify(w.value)} / ${JSON.stringify(a.value)}`);
        else if (JSON.stringify(w.caret) !== JSON.stringify(a.caret)) out.push(`caret ${w.caret} / ${a.caret} in ${JSON.stringify(w.value)}`);
        if (a.box && w.box.some((v, n) => !near(v, a.box[n], 12 + 0.035 * w.box[2]))) out.push(`text box ${w.box} / ${a.box}`);
      }
      if (JSON.stringify(w.sel) !== JSON.stringify(a.sel)) out.push(`selection ${w.sel} / ${a.sel}`);
      for (const k of ['x', 'y']) if (!near(w.cam[k], a.cam[k], 1.5 / w.cam.z)) out.push(`camera ${k} ${w.cam[k]} / ${a.cam[k]}`);
      if (!near(w.cam.z, a.cam.z, 0.01 * w.cam.z)) out.push(`camera z ${w.cam.z} / ${a.cam.z}`);
      if (w.els.length !== a.els.length) out.push(`elements ${w.els.map((e) => e.type)} / ${a.els.map((e) => e.type)}`);
      else w.els.forEach((e, n) => { const d = diffEl(e, a.els[n], w.cam.z); if (d.length) out.push(`element ${n} (${e.type}): ${d.join('; ')}`); });
      if (a.panel) {
        const sections = a.panel.filter((x) => x[0] === 'AXStaticText').map((x) => x[2]).filter((x) => x !== 'Mixed' && x !== 'Equation mode');
        const ws = w.sections.map((x) => x.trim());
        if (JSON.stringify(ws) !== JSON.stringify(sections)) out.push(`sections ${ws} / ${sections}`);
        const on = a.panel.filter((x) => x[4]).map((x) => x[1]);
        if (w.sel.length > 1 ? false : JSON.stringify(w.on) !== JSON.stringify(on)) out.push(`on ${w.on} / ${on}`);
      }
      if (web[i].items && a.menu) {
        const m = (l) => l.replace(/[⌘⇧⌥⌃⌫↵⏎]+.{0,3}$|(Enter|Del|Return)$/, '').trim();
        const x = web[i].items.map((t) => (t.off ? '-' : '') + m(t.label ?? t.text)), y = a.menu.filter((t) => !t[0].endsWith('.')).map((t) => (t[1] ? '' : '-') + t[0]);
        if (JSON.stringify(x) !== JSON.stringify(y)) out.push(`menu ${x} / ${y}`);
      }
      if (out.length) found = out;
    }
    if (found) {
      bad++;
      console.log(`seed ${seed} differs after step ${i} of ${web.length} (web / app):`);
      for (const s of found.slice(0, 6)) console.log('    ' + s.slice(0, 500));
      for (let j = Math.max(0, i - 3); j <= i; j++) { const { state, path, items, ...o } = web[j]; console.log(`  ${j}: ${JSON.stringify(o)}  => ${state.tool} sel ${state.sel} edit ${state.edit} els ${state.els.map((e) => `${e.id}:${e.type}[${Math.round((e.x-state.cam.x)*state.cam.z)},${Math.round((e.y-state.cam.y)*state.cam.z)},${Math.round(e.w*state.cam.z)},${Math.round(e.h*state.cam.z)}]${e.rotation ? 'r' + e.rotation.toFixed(2) : ''}${e.text ? JSON.stringify(e.text) : ''}`).join(' ')}`); }
    }
  }
  if (!found) console.log(`seed ${seed}: ${web.length} steps the same`);
}
console.log(`${seeds.length - bad} of ${seeds.length} the same`);
