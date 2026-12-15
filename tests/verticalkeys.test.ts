import { describe, expect, it } from 'vitest';
import { moveVertically } from '../src/ui/equationfield';

interface Atom {
  id: number;
  type?: string;
  parentBranch?: string;
  parent?: Atom | null;
  children?: Atom[];
  leftSibling?: Atom;
}

/** A model whose atoms are numbered 0..n in the order given; `at` / `offsetOf` look them up. */
function model(atoms: Atom[], position: number) {
  const m = {
    position,
    at: (i: number) => atoms[i],
    offsetOf: (a: Atom) => atoms.indexOf(a),
  };
  return m;
}

function sumWith(nested: boolean) {
  const sum: Atom = { id: 0, type: 'extensible-symbol', parentBranch: 'body', parent: null, children: [] };
  const low: Atom = { id: 1, type: 'mord', parentBranch: 'subscript', parent: sum };
  const high: Atom = { id: 2, type: 'mord', parentBranch: 'superscript', parent: sum };
  sum.children = [low, high];
  if (!nested) return { atoms: [sum, low, high], low, high, sum };
  // _ typed inside the slot: the limit is a subsup atom that holds the digits in a subscript of its own.
  const sub: Atom = { id: 3, type: 'subsup', parentBranch: 'subscript', parent: sum };
  const digit: Atom = { id: 4, type: 'mord', parentBranch: 'subscript', parent: sub };
  sub.children = [digit];
  sum.children = [sub, high];
  return { atoms: [sum, sub, high, digit], low: digit, high, sum };
}

describe('Up and Down between the limits of a sum', () => {
  it('moves from the lower to the upper limit and back', () => {
    const { atoms, low, high } = sumWith(false);
    const m = model(atoms, atoms.indexOf(low));
    expect(moveVertically(m, true)).toBe(true);
    expect(m.position).toBe(atoms.indexOf(high));
    expect(moveVertically(m, true)).toBe(false);
    expect(moveVertically(m, false)).toBe(true);
    expect(m.position).toBe(atoms.indexOf(low));
  });

  it('does so from inside a script of its own in the lower limit', () => {
    const { atoms, low, high } = sumWith(true);
    const m = model(atoms, atoms.indexOf(low));
    expect(moveVertically(m, true)).toBe(true);
    expect(m.position).toBe(atoms.indexOf(high));
  });

  it('selects an empty slot it moves into, and leaves a fraction to MathLive', () => {
    const { atoms, low, high } = sumWith(false);
    high.type = 'placeholder';
    const picked: number[][] = [];
    const m = model(atoms, atoms.indexOf(low));
    expect(moveVertically(m, true, (a, b) => picked.push([a, b]))).toBe(true);
    expect(picked).toEqual([[atoms.indexOf(high) - 1, atoms.indexOf(high)]]);

    // In the numerator of a fraction, Down is MathLive's.
    const frac: Atom = { id: 9, type: 'genfrac', parentBranch: 'body', parent: null, children: [] };
    const top: Atom = { id: 10, type: 'mord', parentBranch: 'above', parent: frac };
    const bottom: Atom = { id: 11, type: 'mord', parentBranch: 'below', parent: frac };
    frac.children = [top, bottom];
    expect(moveVertically(model([frac, top, bottom], 1), false)).toBe(false);
  });
});
