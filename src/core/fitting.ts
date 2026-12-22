/**
 * The most of `n` parts, one after the other, that fit in a line, where
 * `fits(k)` says if the first k do. The first hundred are tried one by one,
 * the rest in doubling and then halving steps: measuring every beginning of a
 * line of ten thousand letters takes seconds.
 */
export function fitting(n: number, fits: (k: number) => boolean): number {
  const singly = Math.min(n, 100);
  let most = 0;
  while (most < singly) {
    if (!fits(most + 1)) return most;
    most++;
  }
  let over = n + 1;
  for (let step = most; over - most > 1; step *= 2) {
    const next = over > n ? Math.min(n, most + step) : Math.floor((most + over) / 2);
    if (fits(next)) most = next;
    else over = next;
  }
  return most;
}
