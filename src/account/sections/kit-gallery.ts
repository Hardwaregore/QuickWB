/**
 * Every part of page/kit.ts on one page, with made-up content: the reference
 * for whoever builds a section, and the place to check a kit change in both
 * themes and at every width. A developer's aid: only in development builds
 * (sections/index.ts leaves it out of a production build) and not in the
 * navigation; open it by its address, #account/kit. It asks the server
 * nothing and changes nothing.
 */
import type { PublicUser } from '../../../server/protocol';
import { icon } from '../../ui/icons';
import { DOLLARS, formatAgo, formatBytes, formatCents, STORAGE_UNITS } from '../page/format';
import {
  badge,
  button,
  card,
  cardFooter,
  copyBlock,
  copyField,
  emptyState,
  errorState,
  externalLink,
  facts,
  field,
  fieldRow,
  fill,
  formDialog,
  inlineStatus,
  list,
  loader,
  meter,
  note,
  numberUnit,
  person,
  revealInput,
  row,
  sectionHeader,
  segmented,
  select,
  skeleton,
  stats,
  switchButton,
  switchRow,
  tabs,
  textArea,
  textInput,
  whileBusy,
} from '../page/kit';
import type { AccountSection, SectionContext } from './index';

const PEOPLE: readonly (PublicUser & { readonly role: string; readonly used: number })[] = [
  { id: 'u-ada', username: 'ada', displayName: 'Ada Lovelace', avatar: 0, role: 'Owner', used: 1_288_490_188 },
  { id: 'u-grace', username: 'grace.h', displayName: 'Grace Hopper', avatar: 0, role: 'Admin', used: 190_840_832 },
  { id: 'u-linus', username: 'linus', displayName: '', avatar: 0, role: 'Member', used: 4_404_019 },
];

const wait = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

function controls(ctx: SectionContext): HTMLElement {
  const name = field(textInput({ placeholder: 'Maths club' }), { label: 'Name', hint: 'A hint says what the value is for.' });
  const broken = field(textInput({ value: 'no spaces please' }), { label: 'Username' });
  broken.setError('Use 3 to 32 letters, digits, dots, dashes or underscores.');
  const role = select({ options: [{ value: 'viewer', label: 'Can view' }, { value: 'editor', label: 'Can edit' }], value: 'editor' });
  const secret = textInput({ type: 'password', class: 'acct-mono', value: 'sk-ant-example-0000' });
  const status = inlineStatus();
  const save = button({ label: 'Save', kind: 'primary', type: 'submit' });
  const form = document.createElement('form');
  form.className = 'acct-form';
  form.noValidate = true;
  form.append(
    fieldRow(name.el, field(role.el, { label: 'Role' }).el),
    broken.el,
    field(revealInput(secret, 'secret'), { label: 'Secret', hint: 'revealInput() adds Show and Hide.' }).el,
    field(textArea({ placeholder: 'Anything else' }), { label: 'Notes', optional: true }).el,
    cardFooter(status.el, button({ label: 'Cancel', kind: 'quiet' }), save),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void whileBusy(save, () => wait(900), 'Saving…').then(() => status.say('Saved', 'ok'));
  });
  form.addEventListener('input', () => ctx.dirty('kit-form', true));
  return card({ title: 'Fields', description: 'field() with textInput(), select(), revealInput() and textArea(); the footer holds an inlineStatus() and the buttons.' }, form);
}

function choices(): HTMLElement {
  const said = inlineStatus();
  const signup = segmented({
    label: 'Who may sign up',
    options: [
      { value: 'open', label: 'Anyone' },
      { value: 'approval', label: 'With approval' },
      { value: 'closed', label: 'Nobody' },
    ],
    value: 'approval',
    onChange: (value) => said.say(`Chosen: ${value}`),
  });
  const locked = switchRow({ label: 'LaTeX figures', hint: 'Compiled on the server.', checked: false });
  locked.setDisabled(true, 'Turned off by your organization.');
  // setHint(): the sentence follows the state.
  const boardsHint = (on: boolean): string => (on ? 'Members can add boards.' : 'Only admins can add boards.');
  const boards = switchRow({ label: 'Members can add boards', hint: boardsHint(true), checked: true, onChange: (on) => boards.setHint(boardsHint(on)) });
  return card(
    { title: 'Choices', description: 'segmented() for a few short options, switchRow() for on and off (the second one changes its hint with setHint()).', actions: [said.el], flush: true },
    h2('div', 'acct-pad', field(signup.el, { label: 'Who may create an account' }).el),
    h2(
      'div',
      'acct-switches',
      switchRow({ label: 'Let members use shared keys', hint: 'Applies at once.', checked: true, onChange: (on) => said.say(on ? 'On' : 'Off', 'ok') }).el,
      boards.el,
      locked.el,
    ),
  );
}

/** A div with a class: the gallery has no styles of its own. */
function h2(tag: 'div', className: string, ...children: Node[]): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.append(...children);
  return el;
}

function buttons(): HTMLElement {
  const busy = button({ label: 'Press to be busy', kind: 'primary' });
  busy.addEventListener('click', () => void whileBusy(busy, () => wait(1500), 'Working…'));
  return card(
    { title: 'Buttons', description: 'button() kinds: default, primary, quiet, danger, quiet-danger; small; with an icon; disabled; busy.' },
    h2(
      'div',
      'acct-inline',
      button({ label: 'Default' }),
      button({ label: 'Primary', kind: 'primary' }),
      button({ label: 'Quiet', kind: 'quiet' }),
      button({ label: 'Danger', kind: 'danger' }),
      button({ label: 'Quiet danger', kind: 'quiet-danger' }),
    ),
    h2(
      'div',
      'acct-inline',
      button({ label: 'New token', icon: 'plus' }),
      button({ label: 'Small', small: true }),
      button({ label: 'Disabled', disabled: true }),
      button({ label: 'Disabled', kind: 'primary', disabled: true }),
      busy,
    ),
    h2('div', 'acct-inline', badge('Member'), badge('Invited', 'accent'), badge('Suspended', 'danger'), badge('Admin', 'strong')),
  );
}

function rows(ctx: SectionContext): HTMLElement {
  const now = Date.now();
  return card(
    { title: 'Members', description: 'list() of row()s with person(), badge(), facts and a menu.', actions: [button({ label: 'Invite', icon: 'plus', small: true })], flush: true },
    list(
      { label: 'Members' },
      ...PEOPLE.map((p, i) =>
        row({
          title: person(p),
          meta: [badge(p.role, p.role === 'Owner' ? 'strong' : 'neutral'), formatBytes(p.used), `Seen ${formatAgo(now - i * 3 * 86_400_000, now)}`],
          menu: {
            label: `Actions for ${p.displayName || p.username}`,
            entries: () => [
              { label: 'Make admin', icon: 'shield', onSelect: () => ctx.toast(`${p.username} is now an admin (not really).`) },
              { label: 'Set storage limit…', icon: 'settings', onSelect: () => undefined },
              'separator',
              {
                label: 'Remove…',
                icon: 'trash',
                danger: true,
                onSelect: () =>
                  void ctx
                    .confirm({
                      title: `Remove ${p.displayName || p.username}?`,
                      message: 'They lose access to the organization’s boards and shared keys. This cannot be undone.',
                      confirmLabel: 'Remove',
                      danger: true,
                      typed: p.username,
                    })
                    .then((ok) => ctx.toast(ok ? 'Removed (not really).' : 'Kept.')),
              },
            ],
          },
        }),
      ),
      row({
        leading: icon('key', 20),
        title: 'Laptop script',
        subtitle: 'Made 3 March 2026',
        meta: [badge('Read only'), 'Never used'],
        trailing: button({ label: 'Delete', kind: 'quiet-danger', small: true }),
      }),
      row({ leading: icon('building', 20), title: 'Maths club', subtitle: '12 members', meta: [badge('Admin')], onOpen: () => ctx.toast('A row with onOpen opens its own page.') }),
      row({ title: person(PEOPLE[2]!), meta: ['switchButton() at the end of a row'], trailing: switchButton({ label: 'Let linus use this key', checked: true }).el }),
      row({
        leading: icon('shield', 20),
        title: 'Grace Hopper set Ada Lovelace’s storage limit to 50 MB, and the title of a row with wrap: true runs on to a second line instead of being cut off.',
        meta: ['Today at 9:56 AM'],
        wrap: true,
      }),
    ),
  );
}

function overview(): HTMLElement {
  const figures = (waiting: number): Parameters<typeof stats>[0] => [
    { label: 'Accounts', value: '12', detail: 'of 20 allowed' },
    { label: 'Waiting', value: String(waiting), detail: waiting === 1 ? 'person' : 'people', ...(waiting > 0 ? { tone: 'accent' as const } : {}) },
    { label: 'Banned', value: '1', tone: 'danger' },
    { label: 'Storage used', value: formatBytes(1_483_735_000), detail: 'Ada stores the most' },
  ];
  let waiting = 2;
  const grid = stats(figures(waiting), { label: 'Server figures' });
  // fill() with a new grid's children: how a section updates its figures.
  const approve = button({ label: 'Approve one', small: true, onClick: () => fill(grid, ...stats(figures((waiting = Math.max(0, waiting - 1)))).children) });
  return card({ title: 'Figures', description: 'stats(): four across, two on a phone; tone draws attention to a figure. Updated with fill().', actions: [approve] }, grid);
}

function dialogs(ctx: SectionContext): HTMLElement {
  const said = inlineStatus();
  const askReason = (): void => {
    const reason = field(textInput({ maxlength: '200' }), { label: 'Reason', optional: true, hint: 'Shown to them when they try to sign in.' });
    let tries = 0;
    void formDialog({
      title: 'Ban linus?',
      message: 'They are signed out everywhere and cannot sign in again until unbanned.',
      content: [reason.el],
      confirmLabel: 'Ban account',
      busyLabel: 'Banning…',
      danger: true,
      submit: async () => {
        await wait(700);
        // The first try is refused, to show how a refusal stays in the dialog.
        return ++tries === 1 ? 'Made up refusal: press the button again.' : '';
      },
    }).then((ok) => said.say(ok ? 'Banned (not really).' : 'Not banned.', ok ? 'ok' : 'info'));
  };
  const askYesNo = (): void =>
    void ctx
      .confirm({ title: 'Sign Grace out everywhere?', message: 'Every session and access token of hers ends.', confirmLabel: 'Sign out everywhere' })
      .then((ok) => said.say(ok ? 'Signed out (not really).' : 'Kept.', ok ? 'ok' : 'info'));
  return card(
    { title: 'Dialogs', description: 'confirm() for yes or no; formDialog() when a value is asked for and the server may refuse it (the dialog then stays open).' },
    cardFooter(said.el, button({ label: 'Sign out everywhere…', onClick: askYesNo }), button({ label: 'Ban…', kind: 'danger', onClick: askReason })),
  );
}

function numbers(): HTMLElement {
  const quota = numberUnit({ value: 5 * 1024 ** 3, units: STORAGE_UNITS, placeholder: 'Server default', unitLabel: 'Storage limit unit' });
  const quotaField = field(quota.el, { label: 'Storage limit', hint: 'Empty uses the server default.' });
  quota.input.addEventListener('input', () => {
    const got = quota.read();
    quotaField.setError(got.kind === 'invalid' ? got.reason : '');
  });
  const spend = numberUnit({ value: 250, units: DOLLARS, prefix: true, placeholder: 'No limit' });
  const spendField = field(spend.el, { label: 'Monthly spending limit', hint: `Now ${formatCents(250)} a month. Empty means no limit.` });
  spend.input.addEventListener('input', () => {
    const got = spend.read();
    spendField.setError(got.kind === 'invalid' ? got.reason : '');
    if (got.kind !== 'invalid') spendField.setHint(got.kind === 'empty' ? 'No limit.' : `${formatCents(got.base)} a month.`);
  });
  return card(
    { title: 'Numbers and values', description: 'numberUnit() for limits, meter() for use, copyField() for things to take elsewhere, facts() for what cannot be changed.' },
    fieldRow(quotaField.el, spendField.el),
    meter({ label: 'Storage used', value: 1.2, max: 5, text: '1.2 GB of 5 GB' }).el,
    meter({ label: 'Spent this month', value: 9.4, max: 10, text: '$9.40 of $10' }).el,
    copyField({ label: 'Share link', value: 'https://quickwb.example/#s/3q2-8kXw0vJm1pT7', hint: 'Anyone with the link can view the board.' }).el,
    copyBlock({
      label: 'Claude Code',
      value: 'claude mcp add --transport http quickwb https://quickwb.example/api/mcp --header "Authorization: Bearer qwb_made-up-token-0000000000000000"',
      hint: 'copyBlock() for text of several lines: it wraps instead of scrolling.',
    }).el,
    facts([
      { label: 'Made', value: '3 March 2026' },
      { label: 'Docs', value: externalLink('modelcontextprotocol.io', 'https://modelcontextprotocol.io') },
    ]),
  );
}

function states(): HTMLElement {
  let fail = true;
  const flaky = loader({
    load: async () => {
      await wait(1200);
      fail = !fail;
      if (!fail) throw new Error('made up');
      return ['One', 'Two'];
    },
    render: (items) => list({ label: 'Loaded' }, ...items.map((title) => row({ title }))),
    skeleton: () => skeleton({ rows: 2 }),
    problem: 'Could not load the list.',
  });
  const reload = button({ label: 'Load again', small: true, onClick: () => void flaky.reload() });
  return card(
    { title: 'States', description: 'tabs() over emptyState(), skeleton(), errorState() and a loader() that fails every other time.' },
    tabs({
      label: 'States',
      tabs: [
        {
          id: 'empty',
          label: 'Empty',
          render: () =>
            emptyState({
              icon: 'key',
              title: 'No access tokens',
              text: 'A token lets a program open your boards without your password.',
              action: button({ label: 'New token', kind: 'primary', icon: 'plus' }),
            }),
        },
        { id: 'loading', label: 'Loading', render: () => [skeleton({ rows: 3 }), skeleton({ lines: 3 })] },
        { id: 'failed', label: 'Failed', render: () => errorState({ title: 'Could not load your organizations.', text: 'Cannot reach the server.', onRetry: () => undefined }) },
        { id: 'loader', label: 'Loader', render: () => [flaky.el, cardFooter(reload)] },
      ],
    }).el,
    note('A note() is for a sentence of explanation with nothing to press.'),
  );
}

export const kitGallery: AccountSection = {
  id: 'kit',
  label: 'Kit',
  icon: 'settings',
  group: 'server',
  unlisted: true,
  visible: () => true,
  mount(container, ctx) {
    container.append(
      sectionHeader({
        title: 'Kit',
        description: 'Everything in page/kit.ts, with made-up content. Development builds only.',
        actions: [button({ label: 'Header action', icon: 'plus' })],
        back: { label: 'Profile', onClick: () => ctx.open('profile') },
      }),
      controls(ctx),
      choices(),
      buttons(),
      dialogs(ctx),
      overview(),
      rows(ctx),
      numbers(),
      states(),
    );
  },
};
