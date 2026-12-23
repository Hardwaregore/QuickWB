/**
 * Connections: letting an AI app or a coding agent (Claude, Claude Code and
 * the like) make and edit the user's boards through this server's MCP
 * endpoint. There are two ways in, and the page shows both: an access token
 * the user makes here and pastes into the agent (contract:
 * server/protocol-mcp.ts), and signing in from the app itself, which is what
 * Claude's custom connectors do (OAuth, contract: server/protocol-oauth.ts).
 *
 * The cards, top to bottom: the access tokens (list, revoke, and "New token",
 * which opens a small form above the list), the connected apps (those that
 * signed in: list and disconnect), how to connect each kind (the server's
 * address and ready-to-paste setup with a placeholder for the secret), and
 * what a connection allows and does not.
 *
 * A new token's secret is shown once, in the card that replaces the form,
 * with the Claude Code command filled in with it (that keeps it in the user's
 * own settings); the settings-file block reads it from QUICKWB_TOKEN instead,
 * since such files are often committed. The secret is never kept anywhere
 * else and is gone when the card is closed or the section is left (leaving
 * before it was copied asks first). Revoking asks first
 * and changes the list only after the server answered. The DOM-free part
 * (snippets, names, wording, list state) is connections-model.ts.
 */
import './connections.css';
import { TOKEN_NAME_MAX, type AccessToken, type AccessTokenCreated, type TokenScope } from '../../../server/protocol-mcp';
import type { OAuthGrant } from '../../../server/protocol-oauth';
import { h } from '../../ui/dom';
import { icon, type IconName } from '../../ui/icons';
import { ApiFailure, errorText } from '../api';
import {
  badge,
  button,
  card,
  cardFooter,
  copyBlock,
  copyField,
  emptyState,
  field,
  inlineStatus,
  list,
  loader,
  note,
  row,
  sectionHeader,
  segmented,
  skeleton,
  textInput,
  uid,
  whileBusy,
} from '../page/kit';
import {
  SECRET_PLACEHOLDER,
  TOKEN_ENV,
  appFacts,
  appName,
  checkTokenName,
  claudeCommand,
  createdText,
  lastUsedText,
  mcpJson,
  mcpUrl,
  scopeHint,
  scopeLabel,
  sortApps,
  suggestName,
  tokenList,
  tokenRoom,
  toolTexts,
  type TokenListAction,
  type TokenListState,
} from './connections-model';
import type { AccountSection } from './index';

/** What a token or a connected app can never do, whatever its scope (the allow-list in protocol-mcp.ts, in plain words). */
const NEVER: readonly string[] = [
  'Change your organizations or who is in them',
  'Change your account, profile or password',
  'Spend money on AI with your key or an organization’s',
];

function group(title: string, iconName: IconName, items: readonly string[], className = ''): HTMLElement {
  const id = uid('conn-group');
  return h(
    'div',
    { class: `acct-conn-group${className ? ` ${className}` : ''}` },
    h('h4', { class: 'acct-conn-group-title', id, text: title }),
    h('ul', { class: 'acct-conn-items', 'aria-labelledby': id }, ...items.map((text) => h('li', { class: 'acct-conn-item' }, icon(iconName, 16), h('span', { text })))),
  );
}

/** What an agent can do with a token or as a connected app, and what it cannot. */
function abilitiesCard(): HTMLElement {
  const tools = toolTexts();
  return card(
    { title: 'What a connection allows', description: 'A token or a connected app reaches your boards and the files on them, nothing else.' },
    h(
      'div',
      { class: 'acct-conn-groups' },
      group(
        'With read only',
        'eye',
        tools.filter((t) => !t.changes).map((t) => t.text),
      ),
      group(
        'With read and write',
        'pencil',
        tools.filter((t) => t.changes && !t.full).map((t) => t.text),
      ),
      group(
        'Only with full access',
        'key',
        tools.filter((t) => t.full).map((t) => t.text),
      ),
      group('Never', 'close', NEVER, 'never'),
    ),
    note('Boards an agent changes are edited live: what it does appears at once in every tab where the board is open, and is saved as it happens. While you have a token or a connected app that can change boards, all your boards work this way.'),
    note('Anyone who has one of your tokens can read your boards, change them if it is read and write, and delete or share them if it has full access, until you revoke it. Changing your password revokes every token and disconnects every app.'),
  );
}

/** Plain words with a value set in monospace: "with your token in place of <your token>". */
function codeText(...parts: readonly (string | { readonly code: string })[]): Node[] {
  return parts.map((p) => (typeof p === 'string' ? document.createTextNode(p) : h('code', { class: 'acct-conn-code', text: p.code })));
}

/** The Claude Code command and the settings-file block, with the secret or the placeholder. */
function setupBlocks(url: string, secret: string | null): { command: HTMLElement; json: HTMLElement } {
  const placeholder = secret === null;
  return {
    command: copyBlock({
      label: 'Claude Code',
      value: claudeCommand(url, secret),
      hint: placeholder ? h('span', null, ...codeText('Run it in a terminal, with your token in place of ', { code: SECRET_PLACEHOLDER }, '.')) : 'Run it in a terminal.',
    }).el,
    // Never the secret itself: such a file is often committed with the project.
    json: copyBlock({
      label: 'Settings file',
      value: mcpJson(url),
      hint: h(
        'span',
        null,
        ...codeText(
          'For agents set up with a file, such as .mcp.json in a project. It reads the token from ',
          { code: TOKEN_ENV },
          ': set that in your shell or your own settings, never in a file of the project.',
        ),
      ),
    }).el,
  };
}

/** A numbered step: what to do, then what to do it with. */
function step(text: Node | string, ...children: HTMLElement[]): HTMLLIElement {
  return h('li', { class: 'acct-conn-step' }, h('p', { class: 'acct-conn-step-text' }, text), ...children);
}

/** The steps of the server's own how-to (protocol-mcp.ts mcpHowTo), with each value ready to copy. */
function connectCard(url: string): HTMLElement {
  const blocks = setupBlocks(url, null);
  return card(
    { title: 'Connect a coding agent', description: 'Claude Code and other agents that take a token.' },
    h(
      'ol',
      { class: 'acct-conn-steps' },
      step('Make an access token above. Choose read only if the agent should only look, read and write to let it draw, full access only if it should also delete and share boards. Copy the token: it is shown once.'),
      step('With Claude Code, one command adds this server and your token:', blocks.command),
      step(
        h(
          'span',
          null,
          ...codeText('Other agents: point them at this address (Model Context Protocol over HTTP) and have them send the header ', { code: `Authorization: Bearer ${SECRET_PLACEHOLDER}` }, '.'),
        ),
        copyField({ label: 'Server address', value: url }).el,
        blocks.json,
      ),
    ),
    note('Then start a new session of the agent and ask it to draw on a board. A token works until you revoke it.'),
  );
}

/** Apps that sign in instead: nothing to copy but the address. */
function signInCard(url: string): HTMLElement {
  return card(
    { title: 'Connect Claude', description: 'Claude’s apps (web, desktop and phone) sign in to QuickWB instead of taking a token.' },
    h(
      'ol',
      { class: 'acct-conn-steps' },
      step('In Claude, open Settings, then Connectors, and add a custom connector.'),
      step('Paste this address as the server’s URL. Leave the client ID and secret empty.', copyField({ label: 'Server address', value: url }).el),
      step('Choose Connect. Claude sends you to QuickWB: sign in and choose what it may do with your boards.'),
    ),
    note('It then appears under Connected apps, where you can disconnect it at any time. Other apps that connect to MCP servers through OAuth work the same way.'),
  );
}

export const connections: AccountSection = {
  id: 'connections',
  label: 'Connections',
  icon: 'plug',
  group: 'sharing',
  visible: () => true,
  mount(container, ctx) {
    const url = mcpUrl(document.baseURI);
    let state: TokenListState = { tokens: [] };
    let loaded = false;
    let gone = false;
    /** The form or the new secret, above the list ('' = neither). */
    let open: '' | 'form' | 'secret' = '';
    const slot = h('div', { hidden: true });

    const status = inlineStatus();
    const roomId = uid('conn-room');
    const newButton = button({ label: 'New token', icon: 'plus', small: true, onClick: () => openForm() });
    newButton.setAttribute('aria-describedby', roomId);

    const dispatch = (action: TokenListAction): void => {
      state = tokenList(state, action);
      if (loaded) body.el.replaceChildren(...renderList());
      paintButton();
    };

    const paintButton = (): void => {
      const room = tokenRoom(state.tokens.length);
      newButton.disabled = !loaded || room.full || open !== '';
      // An empty list has its own button; the header's would say the same twice.
      newButton.hidden = loaded && state.tokens.length === 0 && open === '';
    };

    const tokenRow = (t: AccessToken): HTMLLIElement => {
      const revoke = button({ label: 'Revoke', kind: 'quiet-danger', small: true });
      revoke.setAttribute('aria-label', `Revoke ${t.name}`);
      revoke.dataset.token = t.id;
      revoke.addEventListener('click', () => void revokeToken(t, revoke));
      return row({
        leading: icon('key', 20),
        title: t.name,
        // The facts under the name, so a long name keeps its room; the scope is the one fact that classifies.
        subtitle: [createdText(t.createdAt), lastUsedText(t.lastUsed, Date.now())].filter(Boolean).join(' · '),
        meta: [badge(scopeLabel(t.scope), t.scope === 'full' ? 'danger' : t.scope === 'write' ? 'accent' : 'neutral')],
        trailing: revoke,
      });
    };

    const renderList = (): Node[] => {
      const tokens = state.tokens;
      if (tokens.length === 0) {
        return [
          emptyState({
            icon: 'key',
            title: 'No access tokens',
            text: 'Make one to connect a coding agent such as Claude Code. You choose whether it may change your boards or only read them.',
            action: open === '' ? button({ label: 'New token', icon: 'plus', kind: 'primary', onClick: () => openForm() }) : undefined,
          }),
        ];
      }
      const room = tokenRoom(tokens.length);
      const out: Node[] = [list({ label: 'Access tokens' }, ...tokens.map(tokenRow))];
      if (room.text) {
        const said = note(room.text);
        said.id = roomId;
        said.classList.add('acct-pad', 'acct-conn-room');
        out.push(said);
      }
      return out;
    };

    const body = loader({
      load: () => ctx.api.tokens.list(),
      failed: ctx.failed,
      problem: 'Could not load your access tokens.',
      skeleton: () => skeleton({ rows: 2 }),
      render: (tokens) => {
        state = tokenList(state, { type: 'loaded', tokens });
        loaded = true;
        paintButton();
        return renderList();
      },
    });
    paintButton();

    const tokensCard = card({ title: 'Access tokens', actions: [status.el, newButton], flush: true }, body.el);
    tokensCard.classList.add('qwb-tokens');

    async function revokeToken(t: AccessToken, btn: HTMLButtonElement): Promise<void> {
      const ok = await ctx.confirm({
        title: `Revoke ${t.name}?`,
        message: 'Any agent using this token loses access to your boards at once. This cannot be undone: to connect it again, make a new token.',
        confirmLabel: 'Revoke token',
        danger: true,
      });
      if (!ok || gone) return;
      status.say('');
      // Where focus goes once the row is gone: the next row's button, else the previous one, else the list's own button.
      const buttons = Array.from(body.el.querySelectorAll<HTMLButtonElement>('button[data-token]'));
      const at = buttons.indexOf(btn);
      const nextId = (buttons[at + 1] ?? buttons[at - 1])?.dataset.token;
      try {
        await whileBusy(btn, () => ctx.api.tokens.remove(t.id), 'Revoking…');
      } catch (err) {
        if (ctx.failed(err) || gone) return;
        if (!(err instanceof ApiFailure && err.status === 404)) {
          status.say(`Could not revoke ${t.name}. ${errorText(err)}`, 'problem');
          return;
        }
        // Already gone (revoked in another tab, or by a password change): the list catches up.
      }
      if (gone) return;
      dispatch({ type: 'removed', id: t.id });
      status.say(`Revoked ${t.name}`, 'ok');
      const next = nextId ? body.el.querySelector<HTMLButtonElement>(`button[data-token="${CSS.escape(nextId)}"]`) : null;
      (next ?? (newButton.hidden ? body.el.querySelector<HTMLButtonElement>('.acct-empty button') : newButton))?.focus({ preventScroll: true });
    }

    const closeSlot = (): void => {
      open = '';
      slot.replaceChildren();
      slot.hidden = true;
      ctx.dirty('new-token', false);
      if (loaded) body.el.replaceChildren(...renderList());
      paintButton();
      (newButton.hidden ? body.el.querySelector<HTMLButtonElement>('.acct-empty button') : newButton)?.focus({ preventScroll: true });
    };

    function openForm(): void {
      if (open !== '' || !loaded || tokenRoom(state.tokens.length).full) return;
      open = 'form';
      const suggested = suggestName(state.tokens);
      const name = textInput({ name: 'token-name', autocomplete: 'off', maxlength: String(TOKEN_NAME_MAX), 'data-1p-ignore': 'true', 'data-lpignore': 'true' });
      name.value = suggested;
      const nameField = field(name, { label: 'Name', hint: 'So you can tell your tokens apart: the agent or computer it is for.', narrow: true });
      let scope: TokenScope = 'write';
      const scopeField = field(
        segmented<TokenScope>({
          label: 'Access',
          options: [
            { value: 'write', label: 'Read and write' },
            { value: 'read', label: 'Read only' },
            { value: 'full', label: 'Full access' },
          ],
          value: scope,
          onChange: (value) => {
            scope = value;
            scopeField.setHint(scopeHint(value));
          },
        }).el,
        { label: 'Access', hint: scopeHint(scope) },
      );
      const formStatus = inlineStatus();
      const cancel = button({ label: 'Cancel', kind: 'quiet', onClick: () => void ctx.confirmDiscard().then((ok) => ok && closeSlot()) });
      const create = button({ label: 'Make token', kind: 'primary', type: 'submit' });
      const form = h('form', { class: 'acct-form qwb-token-form', novalidate: true }, nameField.el, scopeField.el, cardFooter(formStatus.el, cancel, create));
      name.addEventListener('input', () => {
        nameField.setError('');
        ctx.dirty('new-token', name.value.trim() !== suggested);
      });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (create.classList.contains('busy')) return;
        formStatus.say('');
        const checked = checkTokenName(name.value, state.tokens);
        if (!checked.ok) {
          nameField.setError(checked.reason);
          name.focus();
          return;
        }
        void whileBusy(create, () => ctx.api.tokens.create(checked.name, scope), 'Making token…').then(
          (made) => {
            if (gone) return;
            ctx.dirty('new-token', false);
            dispatch({ type: 'added', token: made.token });
            showSecret(made);
          },
          (err: unknown) => {
            if (ctx.failed(err) || gone) return;
            if (err instanceof ApiFailure && err.status === 400 && /name/i.test(err.message)) nameField.setError(errorText(err));
            else formStatus.say(errorText(err), 'problem');
            // Over the limit (413 'quota': made in another tab meanwhile): the list catches up and the button says it is full.
            if (err instanceof ApiFailure && (err.status === 413 || err.status === 409)) void body.reload().then(paintButton);
          },
        );
      });
      const formCard = card(
        { title: 'New access token', description: 'You see the token once, right after it is made.' },
        form,
      );
      formCard.classList.add('qwb-new-token');
      slot.replaceChildren(formCard);
      slot.hidden = false;
      if (state.tokens.length === 0) body.el.replaceChildren(...renderList());
      paintButton();
      name.focus();
      name.select();
    }

    function showSecret(made: AccessTokenCreated): void {
      open = 'secret';
      let copied = false;
      const secretField = copyField({
        label: 'Access token',
        value: made.secret,
        hint: 'Keep it out of shared files and chats: it works like a password to your boards.',
      });
      const done = button({ label: 'Done', kind: 'primary' });
      const filled = setupBlocks(url, made.secret);
      const content = h(
        'div',
        { class: 'acct-form' },
        h('p', { class: 'acct-conn-once', role: 'status' }, icon('warning', 16), h('span', { text: 'Copy it now. You will not see this token again.' })),
        secretField.el,
        filled.command,
        filled.json,
        cardFooter(done),
      );
      // Until it is copied, leaving the card (Done, another section, Back, a reload) asks first.
      ctx.dirty('new-token', true, {
        title: 'Close without copying?',
        message: 'This token cannot be shown again. If you have not saved it, revoke it and make a new one.',
        confirmLabel: 'Close',
        cancelLabel: 'Keep it open',
      });
      // Copying what carries the secret counts: the token itself or the command. Not the settings
      // block, which holds only the name of the variable the token goes in.
      const copiedNow = (): void => {
        copied = true;
        ctx.dirty('new-token', false);
      };
      for (const holder of [secretField.el, filled.command]) {
        holder.addEventListener('copy', copiedNow);
        holder.addEventListener('click', (e) => {
          if ((e.target as Element).closest('.acct-copy-btn')) copiedNow();
        });
      }
      done.addEventListener('click', () => {
        if (copied) return closeSlot();
        void ctx.confirmDiscard().then((ok) => ok && !gone && closeSlot());
      });
      const secretCard = card({ title: `${made.token.name} is ready`, description: `${scopeLabel(made.token.scope)}. Paste it into your agent to connect.` }, content);
      secretCard.classList.add('acct-conn-secret', 'qwb-token-secret');
      slot.replaceChildren(secretCard);
      slot.hidden = false;
      paintButton();
      secretField.input.focus({ preventScroll: false });
    }

    // ---- apps that signed in (OAuth)
    let apps: OAuthGrant[] = [];
    const appsStatus = inlineStatus();

    const appRow = (g: OAuthGrant): HTMLLIElement => {
      const name = appName(g);
      const disconnect = button({ label: 'Disconnect', kind: 'quiet-danger', small: true });
      disconnect.setAttribute('aria-label', `Disconnect ${name}`);
      disconnect.dataset.app = g.id;
      disconnect.addEventListener('click', () => void disconnectApp(g, disconnect));
      return row({
        leading: icon('plug', 20),
        title: name,
        subtitle: appFacts(g, Date.now()),
        meta: [badge(scopeLabel(g.scope), g.scope === 'full' ? 'danger' : g.scope === 'write' ? 'accent' : 'neutral')],
        trailing: disconnect,
      });
    };

    const renderApps = (): Node[] => {
      if (apps.length === 0) {
        return [
          emptyState({
            icon: 'plug',
            title: 'No connected apps',
            text: 'An app that signs in to QuickWB, such as Claude with a custom connector, appears here once you allow it.',
          }),
        ];
      }
      return [list({ label: 'Connected apps' }, ...apps.map(appRow))];
    };

    const appsBody = loader({
      load: () => ctx.api.connectedApps.list(),
      failed: ctx.failed,
      problem: 'Could not load your connected apps.',
      skeleton: () => skeleton({ rows: 1 }),
      render: (grants) => {
        apps = sortApps(grants);
        return renderApps();
      },
    });

    const appsCard = card({ title: 'Connected apps', description: 'Apps you signed in to QuickWB from. The name is what the app calls itself.', actions: [appsStatus.el], flush: true }, appsBody.el);
    appsCard.classList.add('qwb-apps');

    async function disconnectApp(g: OAuthGrant, btn: HTMLButtonElement): Promise<void> {
      const name = appName(g);
      const ok = await ctx.confirm({
        title: `Disconnect ${name}?`,
        message: 'It loses access to your boards at once. To use it again, connect it from the app and sign in here.',
        confirmLabel: 'Disconnect',
        danger: true,
      });
      if (!ok || gone) return;
      appsStatus.say('');
      const buttons = Array.from(appsBody.el.querySelectorAll<HTMLButtonElement>('button[data-app]'));
      const at = buttons.indexOf(btn);
      const nextId = (buttons[at + 1] ?? buttons[at - 1])?.dataset.app;
      try {
        await whileBusy(btn, () => ctx.api.connectedApps.remove(g.id), 'Disconnecting…');
      } catch (err) {
        if (ctx.failed(err) || gone) return;
        if (!(err instanceof ApiFailure && err.status === 404)) {
          appsStatus.say(`Could not disconnect ${name}. ${errorText(err)}`, 'problem');
          return;
        }
        // Already gone (ended in another tab, by the app itself, or by a password change): the list catches up.
      }
      if (gone) return;
      apps = apps.filter((other) => other.id !== g.id);
      appsBody.el.replaceChildren(...renderApps());
      appsStatus.say(`Disconnected ${name}`, 'ok');
      const next = nextId ? appsBody.el.querySelector<HTMLButtonElement>(`button[data-app="${CSS.escape(nextId)}"]`) : null;
      next?.focus({ preventScroll: true });
    }

    container.append(
      sectionHeader({
        title: 'Connections',
        description:
          'Let Claude or a coding agent such as Claude Code make and edit your boards: diagrams, designs and notes. It never gets your password: an app signs in here and you choose what it may do, or you give an agent an access token.',
      }),
      slot,
      tokensCard,
      appsCard,
      signInCard(url),
      connectCard(url),
      abilitiesCard(),
    );
    return () => {
      gone = true;
      ctx.dirty('new-token', false);
    };
  },
};
