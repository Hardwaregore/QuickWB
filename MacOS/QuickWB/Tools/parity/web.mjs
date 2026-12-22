// node web.mjs <url> <folder> <steps> <seed...>: random use of the web board, recorded with the state after every step
// (Tools/parity/run.sh calls it). Never touches the clipboard of this Mac.
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../../package.json', import.meta.url));
const { chromium } = require('playwright');
import { writeFileSync } from 'node:fs';
const [url, out, stepsArg, ...seeds] = process.argv.slice(2);
const STEPS = +stepsArg;
const browser = await chromium.launch();
const TEXTS = ['hi', 'a b', 'x\ny', '12', '$x^2$', 'wide words that wrap here'];
const PANEL = ['Ink','Grey','Red','Orange','Green','Blue','Violet','None','Light red','Light yellow','Light blue','Light grey','Thin','Medium','Bold','Extra bold','Solid','Dashed','Dotted','Send to back','Send backward','Bring forward','Bring to front','Duplicate','Lock (right-click to unlock)','Delete','Font size small','Font size medium','Font size large','Font size extra large','Sans-serif','Serif','Monospace','Align left','Align center','Align right','Start: None','Start: Arrow','Start: Triangle','Start: Dot','End: None','End: Arrow','End: Triangle','End: Dot','Start: Bar','End: Bar'];
const KEYS = (process.env.KEYS ?? 'v,h,p,m,e,r,o,d,a,l,t,n,q,cmd+z,cmd+z,cmd+z,shift+cmd+z,cmd+y,cmd+d,Backspace,Delete,cmd+a,shift+cmd+l,cmd+g,shift+cmd+g,Return,],[,shift+],shift+[,cmd+=,cmd+-,cmd+0,Escape,Left,shift+Up,Down,Right,shift+Down').split(',');
const TKEYS = ['Left','Right','Up','Down','shift+Left','Backspace','Return','Escape','Escape','cmd+Left','cmd+Right','cmd+a','shift+cmd+Left','cmd+Return','alt+Backspace'];
const BIG = {']':'BracketRight','[':'BracketLeft','=':'Equal','-':'Minus','0':'Digit0'};
const NAMED = {Return:'Enter',Left:'ArrowLeft',Right:'ArrowRight',Up:'ArrowUp',Down:'ArrowDown'};
const pw = (k) => { if (k === '!') return 'Shift+Digit1'; const p = k.split('+'); const last = p.pop(); const mods = p.map((m) => ({cmd:'Meta',shift:'Shift',alt:'Alt'}[m])); return [...mods, NAMED[last] ?? BIG[last] ?? (/^[a-z]$/.test(last) && p.length ? 'Key'+last.toUpperCase() : last)].join('+'); };
async function run(seed) {
  let st = seed * 7919 + 13;
  const rnd = () => { st = (Math.imul(st, 1103515245) + 12345) & 0x7fffffff; return ((st >> 8) & 0x3fffff) / 0x400000; };
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(() => { try { localStorage.setItem('quickwb.signin-prompted', '1'); } catch {} });
  await ctx.route(/anthropic/, (r) => r.abort());
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url + '#board');
  await page.waitForFunction(() => document.documentElement.dataset.ready === 'true' && window.__quickwb);
  const names = new Map();
  const state = async () => {
    const s = await page.evaluate(() => {
      const s = window.__quickwb.store;
      const vis = (e) => e.getClientRects().length > 0;
      const ta = document.querySelector('textarea.text-editor-input');
      return { els: JSON.parse(JSON.stringify(s.elements)), sel: [...s.selection], tool: s.tool, locked: s.toolLocked, edit: s.editingId, cam: { ...s.camera }, undo: s.canUndo, redo: s.canRedo, mode: s.mode,
        sections: [...document.querySelectorAll('.style-panel .style-section > .style-label-row > .style-label, .style-panel .style-section > .style-label')].filter(vis).map((e) => e.textContent),
        on: [...document.querySelectorAll('.style-panel [aria-checked="true"], .style-panel [aria-pressed="true"]')].filter(vis).map((e) => e.getAttribute('aria-label')),
        caret: ta ? [ta.selectionStart, ta.selectionEnd] : null, value: ta?.value ?? null, box: ta ? (({ x, y, width, height }) => [x, y, width, height])(ta.getBoundingClientRect()) : null };
    });
    const name = (id) => { if (!names.has(id)) names.set(id, 'n' + names.size); return names.get(id); };
    for (const e of s.els) { e.id = name(e.id); if (e.group) e.group = name(e.group); }
    s.sel = s.sel.map(name).sort(); s.edit = s.edit && name(s.edit);
    return s;
  };
  const near = (s) => {
    // The handles of the one selected element, turned with it.
    const one = s.sel.length === 1 && !s.edit && rnd() < 0.45 && s.els.find((e) => e.id === s.sel[0]);
    if (one) {
      const z = s.cam.z, [hx, hy, out] = pick([[-1, -1, 0], [1, 1, 0], [1, -1, 0], [-1, 1, 0], [0, 1, 0], [1, 0, 0], [0, -1, 24], [0, -1, 24], [0, -1, 24]]);
      const dx = hx * one.w * z / 2, dy = hy * one.h * z / 2 - out, r = one.rotation, c = [(one.x + one.w / 2 - s.cam.x) * z, (one.y + one.h / 2 - s.cam.y) * z];
      const p = [Math.round(c[0] + dx * Math.cos(r) - dy * Math.sin(r)), Math.round(c[1] + dx * Math.sin(r) + dy * Math.cos(r))];
      if (p[0] > 300 && p[0] < 1400 && p[1] > 90 && p[1] < 760) return p;
    }
    const el = s.els.length && rnd() < 0.8 ? pick(s.els) : null;
    if (el) {
      const c = s.cam, fx = pick([0, 0.5, 1, rnd()]), fy = pick([0, 0.5, 1, rnd()]);
      const p = [Math.round((el.x + fx * el.w - c.x) * c.z) + pick([0, 0, 0, 6, -6]), Math.round((el.y + fy * el.h - c.y) * c.z) + pick([0, 0, 0, 6, -6])];
      if (p[0] > 300 && p[0] < 1400 && p[1] > 90 && p[1] < 760) return p;
    }
    return [int(300, 1400), int(90, 760)];
  };
  const steps = [];
  let s = await state(), last = [];
  const key = (k) => page.keyboard.press(pw(k));
  for (let i = 0; i < STEPS; i++) {
    let op;
    const w = rnd() * 100;
    if (s.edit) {
      if (w < 35) op = { op: 'type', t: pick(TEXTS) };
      else if (w < 70) op = { op: 'key', k: pick(TKEYS) };
      else if (w < 85) op = { op: 'style', l: null };
      else { op = { op: 'click', p: near(s), n: 1, m: [] }; const b = s.box; if (b && rnd() < 0.7) op.p = [Math.round(b[0] + 6 + rnd() * Math.max(0, b[2] - 12)), Math.round(b[1] + 3 + rnd() * (b[3] - 6))]; if (op.p[0] < 300 || op.p[0] > 1400 || op.p[1] < 90 || op.p[1] > 760) op.p = [int(300, 1400), int(90, 760)]; }
    } else if (w < 40) { op = { op: 'key', k: pick(KEYS) }; if (op.k === 'cmd+a' && !s.els.length) continue; }
    else if (w < 65) op = { op: 'drag', a: near(s), b: near(s), m: pick([[], [], [], ['shift'], ['alt'], ['shift', 'alt'], ['cmd']]) };
    else if (w < (process.env.CLIP ? 71 : 80)) op = { op: 'click', p: near(s), n: pick([1, 1, 2]), m: pick([[], [], [], ['shift']]) };
    else if (w < 82 && process.env.CLIP) op = { op: 'clip', k: pick(['c', 'c', 'x', 'v', 'v', 'v']) };
    else if (w < 88) op = { op: 'menu', p: near(s), r: rnd() };
    else op = { op: 'style', l: null };
    if (op.op === 'style') {
      const has = await page.evaluate(() => [...document.querySelectorAll('.style-panel button[aria-label]')].filter((e) => e.getClientRects().length && !e.disabled).map((e) => e.getAttribute('aria-label')));
      const all = PANEL.filter((l) => has.includes(l));
      if (!all.length) continue;
      op.l = pick(all);
    }
    const at = op.a ?? op.p;
    // (Not a double click by accident.)
    if (at && last.some((p) => Math.hypot(at[0] - p[0], at[1] - p[1]) < 30)) { op.wait = 700; await page.waitForTimeout(700); }
    if (op.op === 'key') await key(op.k);
    else if (op.op === 'clip') await page.evaluate((k) => {
      // (Never the clipboard of this Mac.)
      if (k !== 'v') { const dt = new DataTransfer(); const e = new ClipboardEvent(k === 'c' ? 'copy' : 'cut', { clipboardData: dt, bubbles: true, cancelable: true }); document.body.dispatchEvent(e); if (e.defaultPrevented) window.__clip = dt; }
      else if (window.__clip) { const dt = new DataTransfer(); for (const t of window.__clip.types) dt.setData(t, window.__clip.getData(t)); document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); }
    }, op.k);
    else if (op.op === 'type') for (const ch of op.t) await page.keyboard.press(ch === '\n' ? 'Enter' : ch);
    else if (op.op === 'style') await page.locator(`.style-panel button[aria-label="${op.l}"]`).first().click();
    else if (op.op === 'menu') {
      await page.mouse.click(...op.p, { button: 'right' });
      await page.waitForTimeout(60);
      op.items = await page.evaluate(() => [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')].map((e) => ({ label: (e.querySelector('.menu-label')?.textContent ?? e.childNodes[0]?.textContent ?? e.textContent), text: e.textContent, off: e.getAttribute('aria-disabled') === 'true' || e.disabled === true })));
      const ok = op.items.filter((x) => !x.off && /^(Select all|Duplicate|Delete|Bring|Send|Lock|Unlock|Group|Ungroup|Undo|Redo|Zoom|Edit)/.test(x.text));
      const it = ok.length ? ok[Math.floor(op.r * ok.length)] : null;
      if (it && rnd() < 0.7) { op.choose = it.text; await page.locator('[role="menu"] [role^="menuitem"]').nth(op.items.indexOf(it)).click(); }
      else await key('Escape');
      await page.waitForTimeout(40);
    } else {
      const mods = op.m.map((m) => ({ cmd: 'Meta', shift: 'Shift', alt: 'Alt' }[m]));
      for (const m of mods) await page.keyboard.down(m);
      if (op.op === 'click') await page.mouse.click(...op.p, { clickCount: op.n });
      else {
        await page.mouse.move(...op.a);
        await page.mouse.down();
        op.path = [op.a];
        for (let k = 1; k <= 12; k++) { const q = [Math.round(op.a[0] + (op.b[0] - op.a[0]) * k / 12), Math.round(op.a[1] + (op.b[1] - op.a[1]) * k / 12)]; op.path.push(q); await page.mouse.move(...q); }
        await page.mouse.up();
      }
      for (const m of mods) await page.keyboard.up(m);
    }
    if (at) last = [op.a, op.b, op.p].filter(Boolean);
    await page.waitForTimeout(50);
    // (Zooming to a place is animated.)
    await page.evaluate(async () => { const c = () => JSON.stringify(window.__quickwb.store.camera); for (let was = ''; was !== c();) { was = c(); await new Promise((r) => setTimeout(r, 40)); } });
    s = await state();
    steps.push({ ...op, state: JSON.parse(JSON.stringify(s)) });
  }
  if (errors.length) console.log(`seed ${seed}: page errors`, errors);
  writeFileSync(`${out}/web-${seed}.json`, JSON.stringify({ seed, steps }));
  await ctx.close();
  console.log(`seed ${seed}: ${steps.length} steps, ${s.els.length} elements`);
}
const queue = [...seeds];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) { const n = +queue.shift(); await run(n).catch((e) => console.log(`seed ${n} stopped: ${e.message.slice(0, 600)}`)); } }));
await browser.close();
