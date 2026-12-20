/**
 * The account page's navigation: one link per section. A column beside the
 * content on wide screens; on a phone the same links become a strip under the
 * header that scrolls sideways and stays at the top (page.css).
 *
 * The links are real links (#account/<id>), so they can be opened in a new
 * tab or copied; a plain click is handed to `onGo`, which switches sections
 * without loading a page.
 */
import { h } from '../../ui/dom';
import { icon, type IconName } from '../../ui/icons';
import { groupSections, type SectionGroup } from './paths';

export interface NavItem {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly group?: SectionGroup;
}

export interface Nav {
  readonly el: HTMLElement;
  setItems(items: readonly NavItem[]): void;
  /** Mark the open section (aria-current) and bring its link into view. */
  setCurrent(id: string): void;
}

export function createNav(o: { hrefOf(id: string): string; onGo(id: string): void }): Nav {
  const listEl = h('ul', { class: 'acct-nav-list' });
  const el = h('nav', { class: 'acct-nav', 'aria-label': 'Account sections' }, listEl);
  let links: HTMLAnchorElement[] = [];
  let current = '';

  const mark = (): void => {
    for (const link of links) {
      if (link.dataset.section === current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const at = links.find((l) => l.dataset.section === current);
    // Only the strip scrolls sideways; never scroll the page for this.
    if (at && listEl.scrollWidth > listEl.clientWidth) {
      listEl.scrollTo({ left: at.offsetLeft - (listEl.clientWidth - at.offsetWidth) / 2 });
    }
  };

  // Arrow keys step through the links (either direction pair: the list is a column or a row).
  listEl.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (at < 0) return;
    let next: number;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = Math.min(links.length - 1, at + 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = Math.max(0, at - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = links.length - 1;
    else return;
    e.preventDefault();
    links[next]!.focus();
  });

  return {
    el,
    setItems(items) {
      links = [];
      const nodes: HTMLElement[] = [];
      groupSections(items).forEach((group, g) => {
        // A gap between groups; not a list item to a screen reader.
        if (g > 0) nodes.push(h('li', { class: 'acct-nav-gap', role: 'presentation', 'aria-hidden': 'true' }));
        for (const item of group) {
          const link = h(
            'a',
            { class: `acct-nav-link${item.group === 'danger' ? ' danger' : ''}`, href: o.hrefOf(item.id), dataset: { section: item.id } },
            icon(item.icon, 18),
            h('span', { class: 'acct-nav-label', text: item.label }),
          );
          link.addEventListener('click', (e) => {
            // A new tab, a new window, a download: the browser's business.
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            o.onGo(item.id);
          });
          links.push(link);
          nodes.push(h('li', { class: 'acct-nav-item' }, link));
        }
      });
      listEl.replaceChildren(...nodes);
      mark();
    },
    setCurrent(id) {
      current = id;
      mark();
    },
  };
}
