/**
 * Inline SVG icons (24x24 viewBox, 1.75 stroke, round caps/joins,
 * `currentColor`, no fill) in one consistent hand-drawn-free, geometric
 * style. Built with document.createElementNS -- no innerHTML.
 * Owner: ui-chrome agent.
 */

export type IconName =
  // tools
  | 'select' | 'hand' | 'pen' | 'pencil' | 'highlighter' | 'eraser'
  | 'rect' | 'ellipse' | 'diamond' | 'line' | 'arrow' | 'text' | 'note' | 'image'
  | 'lock' | 'unlock' | 'pin' | 'solve' | 'settings' | 'graph' | 'mouse' | 'handwriting'
  // accounts
  | 'user' | 'boards' | 'signout'
  // home page
  | 'search' | 'more' | 'sort' | 'people' | 'eye' | 'offline'
  // actions
  | 'menu' | 'undo' | 'redo' | 'plus' | 'minus' | 'fit' | 'export' | 'download' | 'open'
  | 'trash' | 'copy' | 'duplicate' | 'paste' | 'cut'
  | 'front' | 'back' | 'forward' | 'backward'
  | 'sun' | 'moon' | 'help' | 'close' | 'check' | 'crop' | 'file' | 'keyboard' | 'send' | 'group' | 'ungroup'
  // style
  | 'align-left' | 'align-center' | 'align-right'
  | 'dash-solid' | 'dash-dashed' | 'dash-dotted'
  | 'head-none' | 'head-arrow' | 'head-triangle' | 'head-dot'
  | 'chevron-down'
  // account page
  | 'chevron-left' | 'chevron-right' | 'building' | 'plug' | 'shield' | 'warning' | 'key';

type Shape = readonly [tag: 'path' | 'circle' | 'rect', attrs: Readonly<Record<string, string | number>>];

const p = (d: string): Shape => ['path', { d }];
/** Solid shape (arrowheads, dots). */
const solid = (s: Shape): Shape => [s[0], { ...s[1], fill: 'currentColor' }];

const ICONS: Record<IconName, readonly Shape[]> = {
  select: [p('M6 3.5v15.2l4.2-4 2.9 6.3 2.6-1.2-2.9-6.2h5.8z')],
  hand: [
    p('M8 13V5.5a1.5 1.5 0 0 1 3 0V11'),
    p('M11 10.5V4a1.5 1.5 0 0 1 3 0v6.5'),
    p('M14 10.5V5.5a1.5 1.5 0 0 1 3 0v6'),
    p('M17 9.5a1.5 1.5 0 0 1 3 0V14a7 7 0 0 1-7 7h-1.2a6 6 0 0 1-4.6-2.2L4 15a1.6 1.6 0 0 1 2.4-2.1L8 14.5'),
  ],
  // A nib. The pencil also stands for editing and renaming.
  pen: [
    p('M12 6l6 6 2.6-2.6-6-6z'),
    p('M17.2 11.1l-1.3 6.5L3.4 20.6l3-12.5 6.5-1.3'),
    p('M3.4 20.6l6.5-6.5'),
    ['circle', { cx: 11.1, cy: 12.9, r: 1.7 }],
  ],
  pencil: [p('M15.5 4.5a2.1 2.1 0 0 1 3 0l1 1a2.1 2.1 0 0 1 0 3L8.5 19.5 4 20.5l1-4.5z'), p('M13.5 6.5l4 4')],
  highlighter: [p('M9 11.5l-5.5 5.5v3.5h8.5l3-3'), p('M20.5 12.5l-4.4 4.4a1.8 1.8 0 0 1-2.5 0l-5-5a1.8 1.8 0 0 1 0-2.5L13 5')],
  eraser: [
    p('M8 20.5l-4.3-4.3a1.5 1.5 0 0 1 0-2.1l9.6-9.6a1.5 1.5 0 0 1 2.1 0l4.6 4.6a1.5 1.5 0 0 1 0 2.1L11.2 20.5'),
    p('M8 20.5h12.5'),
    p('M6.5 11l6.8 6.8'),
  ],
  rect: [['rect', { x: 4, y: 5, width: 16, height: 14, rx: 2.5 }]],
  ellipse: [['circle', { cx: 12, cy: 12, r: 8.25 }]],
  diamond: [p('M10.6 3.9a2 2 0 0 1 2.8 0l6.7 6.7a2 2 0 0 1 0 2.8l-6.7 6.7a2 2 0 0 1-2.8 0l-6.7-6.7a2 2 0 0 1 0-2.8z')],
  line: [p('M5 19L19 5')],
  arrow: [p('M5 19L19 5'), p('M10 5h9v9')],
  text: [p('M5 7V5h14v2'), p('M12 5v14'), p('M9 19h6')],
  note: [
    p('M5.5 4h13A1.5 1.5 0 0 1 20 5.5V14l-6 6H5.5A1.5 1.5 0 0 1 4 18.5v-13A1.5 1.5 0 0 1 5.5 4z'),
    p('M20 14h-4.5a1.5 1.5 0 0 0-1.5 1.5V20'),
  ],
  image: [
    ['rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 2.5 }],
    ['circle', { cx: 9, cy: 9.5, r: 1.6 }],
    p('M20.5 15.5l-4.8-4.8L6 19.5'),
  ],
  // Sparkles: "work it out for me".
  solve: [
    p('M10 4.5l1.6 4.4 4.4 1.6-4.4 1.6L10 16.5l-1.6-4.4L4 10.5l4.4-1.6z'),
    p('M17.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z'),
    p('M18 4v3'),
    p('M16.5 5.5h3'),
  ],
  // A written squiggle becoming a typeset sum sign: handwriting to LaTeX.
  handwriting: [p('M3.5 15.5c1.2-3.6 2.6-3.6 3.2-.6s2 3 3.3-.4'), p('M20.5 5.5h-7l4.2 6.5-4.2 6.5h7')],
  // Sliders.
  settings: [
    p('M4 7h9'),
    p('M17 7h3'),
    ['circle', { cx: 15, cy: 7, r: 2 }],
    p('M4 17h3'),
    p('M11 17h9'),
    ['circle', { cx: 9, cy: 17, r: 2 }],
  ],
  // Axes with a curve.
  graph: [p('M4 4v16h16'), p('M7 16c1.8 0 2.4-9 5-9s2.6 6 4.5 6c1.4 0 2.3-2 3.5-6')],
  mouse: [['rect', { x: 7, y: 3, width: 10, height: 18, rx: 5 }], p('M12 7v3.5')],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 9.5, rx: 2 }], p('M8 11V7.5a4 4 0 0 1 8 0V11')],
  unlock: [['rect', { x: 5, y: 11, width: 14, height: 9.5, rx: 2 }], p('M8 11V7.5a4 4 0 0 1 7.7-1.5')],
  // Keep tool active (tool persistence); the padlocks are for element locking only.
  pin: [p('M8.5 4h7'), p('M10 4v5.5L6.5 14h11L14 9.5V4'), p('M12 14v6.5')],

  user: [['circle', { cx: 12, cy: 8, r: 4 }], p('M4.5 20.5a7.5 7.5 0 0 1 15 0')],
  boards: [
    ['rect', { x: 3.5, y: 4, width: 7, height: 7, rx: 1.5 }],
    ['rect', { x: 13.5, y: 4, width: 7, height: 7, rx: 1.5 }],
    ['rect', { x: 3.5, y: 13.5, width: 7, height: 7, rx: 1.5 }],
    ['rect', { x: 13.5, y: 13.5, width: 7, height: 7, rx: 1.5 }],
  ],
  signout: [p('M10 4H6.5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2H10'), p('M15 8l4 4-4 4'), p('M19 12H9')],

  search: [['circle', { cx: 11, cy: 11, r: 6.5 }], p('M20 20l-4.4-4.4')],
  // More actions: three dots in a row.
  more: [
    solid(['circle', { cx: 5.5, cy: 12, r: 0.9 }]),
    solid(['circle', { cx: 12, cy: 12, r: 0.9 }]),
    solid(['circle', { cx: 18.5, cy: 12, r: 0.9 }]),
  ],
  sort: [p('M7.5 5v14'), p('M4 15.5L7.5 19l3.5-3.5'), p('M16.5 19V5'), p('M13 8.5L16.5 5 20 8.5')],
  // Shared with other people.
  people: [
    ['circle', { cx: 9, cy: 8.5, r: 3.5 }],
    p('M2.5 20a6.5 6.5 0 0 1 13 0'),
    p('M16 5.3a3.5 3.5 0 0 1 0 6.4'),
    p('M18.2 14.3a6.5 6.5 0 0 1 3.3 5.7'),
  ],
  // May look, not change.
  eye: [p('M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z'), ['circle', { cx: 12, cy: 12, r: 2.75 }]],
  // A cloud, struck through.
  offline: [
    p('M9.2 6.5A6 6 0 0 1 17.9 11.04a3.75 3.75 0 0 1 2.07 6.41'),
    p('M16.4 18.5H7a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 .35-.72'),
    p('M4.5 4.5l15 15'),
  ],

  menu: [p('M4 7h16'), p('M4 12h16'), p('M4 17h16')],
  undo: [p('M9 14L4.5 9.5 9 5'), p('M4.5 9.5H14a5 5 0 0 1 0 10h-3')],
  redo: [p('M15 14l4.5-4.5L15 5'), p('M19.5 9.5H10a5 5 0 0 0 0 10h3')],
  plus: [p('M12 5v14'), p('M5 12h14')],
  minus: [p('M5 12h14')],
  fit: [
    p('M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9'),
    p('M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9'),
    p('M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15'),
    p('M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15'),
  ],
  export: [p('M12 15V3.5'), p('M7.5 8L12 3.5 16.5 8'), p('M4 14v4.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V14')],
  download: [p('M12 3.5V15'), p('M7.5 10.5L12 15l4.5-4.5'), p('M4 14v4.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V14')],
  open: [p('M3.5 7A1.5 1.5 0 0 1 5 5.5h4l2 2h8A1.5 1.5 0 0 1 20.5 9v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18z')],
  trash: [
    p('M4 6.5h16'),
    p('M9 6.5V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2'),
    p('M6 6.5l.9 12.6a2 2 0 0 0 2 1.9h6.2a2 2 0 0 0 2-1.9L18 6.5'),
    p('M10 10.5v6'),
    p('M14 10.5v6'),
  ],
  copy: [['rect', { x: 8.5, y: 8.5, width: 12, height: 12, rx: 2 }], p('M15.5 8.5V5.5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3')],
  duplicate: [
    ['rect', { x: 8.5, y: 8.5, width: 12, height: 12, rx: 2 }],
    p('M15.5 8.5V5.5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3'),
    p('M14.5 12v5'),
    p('M12 14.5h5'),
  ],
  paste: [
    ['rect', { x: 8.5, y: 2.5, width: 7, height: 4, rx: 1 }],
    p('M15.5 4.5h2A2 2 0 0 1 19.5 6.5V19a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2V6.5a2 2 0 0 1 2-2h2'),
  ],
  cut: [
    ['circle', { cx: 6.5, cy: 17.5, r: 3 }],
    ['circle', { cx: 17.5, cy: 17.5, r: 3 }],
    p('M8.6 15.4L19 4'),
    p('M15.4 15.4L5 4'),
  ],
  send: [p('M12 19V5'), p('M5.5 11.5L12 5l6.5 6.5')],
  group: [['rect', { x: 3.5, y: 3.5, width: 11, height: 11, rx: 1.5 }], ['rect', { x: 9.5, y: 9.5, width: 11, height: 11, rx: 1.5 }]],
  ungroup: [['rect', { x: 3.5, y: 3.5, width: 8, height: 8, rx: 1.5 }], ['rect', { x: 12.5, y: 12.5, width: 8, height: 8, rx: 1.5 }]],
  front: [p('M5 4h14'), p('M12 20V8.5'), p('M7.5 13L12 8.5l4.5 4.5')],
  forward: [p('M12 19V5'), p('M7.5 9.5L12 5l4.5 4.5')],
  backward: [p('M12 5v14'), p('M7.5 14.5L12 19l4.5-4.5')],
  back: [p('M5 20h14'), p('M12 4v11.5'), p('M7.5 11l4.5 4.5 4.5-4.5')],
  sun: [
    ['circle', { cx: 12, cy: 12, r: 4 }],
    p('M12 2.5v2'),
    p('M12 19.5v2'),
    p('M2.5 12h2'),
    p('M19.5 12h2'),
    p('M5.3 5.3l1.4 1.4'),
    p('M17.3 17.3l1.4 1.4'),
    p('M5.3 18.7l1.4-1.4'),
    p('M17.3 6.7l1.4-1.4'),
  ],
  moon: [p('M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z')],
  help: [['circle', { cx: 12, cy: 12, r: 9 }], p('M9.5 9.5a2.6 2.6 0 0 1 5 .9c0 1.7-2.5 2.2-2.5 3.9'), p('M12 17.3h.01')],
  close: [p('M6.5 6.5l11 11'), p('M17.5 6.5l-11 11')],
  check: [p('M5 12.5l4.5 4.5L19 7.5')],
  crop: [p('M6.5 2.5v13a2 2 0 0 0 2 2h13'), p('M17.5 21.5v-13a2 2 0 0 0-2-2h-13')],
  file: [p('M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8z'), p('M14 3.5V8h4.5')],
  keyboard: [
    ['rect', { x: 2.5, y: 6, width: 19, height: 12, rx: 2 }],
    p('M6.5 10h.01'),
    p('M10 10h.01'),
    p('M14 10h.01'),
    p('M17.5 10h.01'),
    p('M8 14h8'),
  ],

  'align-left': [p('M4 6h16'), p('M4 12h10'), p('M4 18h13')],
  'align-center': [p('M4 6h16'), p('M7 12h10'), p('M5.5 18h13')],
  'align-right': [p('M4 6h16'), p('M10 12h10'), p('M7 18h13')],
  'dash-solid': [p('M4 12h16')],
  'dash-dashed': [p('M4 12h4'), p('M10 12h4'), p('M16 12h4')],
  'dash-dotted': [p('M4.5 12h.01'), p('M8.25 12h.01'), p('M12 12h.01'), p('M15.75 12h.01'), p('M19.5 12h.01')],
  'head-none': [p('M4 12h16')],
  'head-arrow': [p('M4 12h15'), p('M14.5 7.5L19 12l-4.5 4.5')],
  'head-triangle': [p('M4 12h10'), solid(p('M14 7.5l6 4.5-6 4.5z'))],
  'head-dot': [p('M4 12h11'), solid(['circle', { cx: 17, cy: 12, r: 2.75 }])],
  'chevron-down': [p('M6.5 9.5L12 15l5.5-5.5')],

  'chevron-left': [p('M14.5 6.5L9 12l5.5 5.5')],
  'chevron-right': [p('M9.5 6.5L15 12l-5.5 5.5')],
  // An organization.
  building: [
    p('M5 20.5v-15A1.5 1.5 0 0 1 6.5 4h6A1.5 1.5 0 0 1 14 5.5v15'),
    p('M14 10h3.5a1.5 1.5 0 0 1 1.5 1.5v9'),
    p('M3.5 20.5h17'),
    p('M8 8h3'),
    p('M8 11.5h3'),
    p('M8 15h3'),
  ],
  // Other programs connecting (access tokens, MCP).
  plug: [p('M9 3.5V8'), p('M15 3.5V8'), p('M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0z'), p('M12 17v3.5')],
  shield: [p('M12 3.5l7 2.5v5.5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6z')],
  warning: [p('M10.7 4.6a1.5 1.5 0 0 1 2.6 0l7.4 13a1.5 1.5 0 0 1-1.3 2.2H4.6a1.5 1.5 0 0 1-1.3-2.2z'), p('M12 9.5V14'), p('M12 17h.01')],
  key: [['circle', { cx: 7.75, cy: 16.25, r: 4.25 }], p('M10.8 13.2L20 4'), p('M16.5 7.5L19 10'), p('M13.8 10.2l2 2')],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A fresh <svg> element (default 20 px) for the icon; aria-hidden. */
export function icon(name: IconName, size = 20): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon');
  // Dotted dash sample needs fatter dots to read at 20 px.
  if (name === 'dash-dotted') svg.setAttribute('stroke-width', '2.6');
  for (const [tag, attrs] of ICONS[name]) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.append(el);
  }
  return svg;
}
