// core/handles.ts.
import { rng, writeFixture } from './lib.mjs';
import { Calls, SCALES, makers, pack } from './geometry-lib.mjs';
import * as H from '../../../../src/core/handles.ts';

const rand = rng(3);
const m = makers(rand);
const calls = new Calls();
const kinds = Object.values(m.kinds);

calls.add('selectionFrame', [[]], null);
for (const s of SCALES) {
  calls.scale = s;
  for (let i = 0; i < 25; i++) {
    const els = Array.from({ length: 1 + (i % 3) }, () => m.pick(kinds)(s));
    const frame = H.selectionFrame(els);
    calls.add('selectionFrame', [els.map(pack)], frame);
    const camera = { x: m.num(-99, 99) * s, y: m.num(-99, 99) * s, z: m.pick([0.05, 0.2, 0.4, 1, 3]) / s };
    calls.add('frameCorners', [frame], H.frameCorners(frame));
    calls.add('frameAABB', [frame], H.frameAABB(frame));
    calls.add('frameHandles', [frame, camera], H.frameHandles(frame, camera));
    calls.add('isSmallFrame', [frame, camera], H.isSmallFrame(frame, camera));
    const line = m.pick([m.kinds.line, m.kinds.curve, m.kinds.flatLine])(s);
    const handles = H.lineHandles(line, camera);
    calls.add('lineHandles', [pack(line), camera], handles);
    calls.add('lineHandleRadius', [pack(line), camera], H.lineHandleRadius(line, camera));
    const near = { x: handles[0].x + m.num(-15, 15), y: handles[0].y + m.num(-15, 15) };
    calls.add('hitHandle', [handles, near], H.hitHandle(handles, near));
    calls.add('hitHandle', [handles, near, 3], H.hitHandle(handles, near, 3));
    const crop = m.rect(s);
    calls.add('cropHandles', [crop, camera], H.cropHandles(crop, camera));
    for (const id of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w', 'rotate']) {
      const p = m.point(s, 200);
      calls.add('resizeCrop', [crop, id, p], H.resizeCrop(crop, id, p));
    }
  }
}
calls.scale = 1;
const cam = { x: 0, y: 0, z: 1 };
for (const [w, h] of [[0, 0], [0, 100], [100, 0], [9.9, 9.9], [10, 1], [39.9, 200], [40, 200], [200, 39.9], [28, 28], [27.9, 500]]) {
  for (const rotation of [0, 0.3, Math.PI / 4, -2.5, 100]) {
    const frame = { cx: 5, cy: 6, w, h, rotation };
    calls.add('frameHandles', [frame, cam], H.frameHandles(frame, cam));
    calls.add('isSmallFrame', [frame, cam], H.isSmallFrame(frame, cam));
  }
}
calls.add('hitHandle', [[], { x: 0, y: 0 }], null);
calls.add('resizeCrop', [{ x: 1, y: 2, w: 3, h: 4 }, 'se', { x: NaN, y: 0 }], { x: 1, y: 2, w: 3, h: 4 });
writeFixture('handles', calls.list);
