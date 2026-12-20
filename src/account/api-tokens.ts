/**
 * Client of access tokens (wire contract: server/protocol-mcp.ts):
 * `api.tokens` of createApi(). These routes take a session only.
 */
import { TOKEN_PREFIX, type AccessToken, type AccessTokenCreated, type TokenScope } from '../../server/protocol-mcp';
import { expect, id, isRec, list, num, oneOf, record, seg, str, type Wire } from './api-wire';

export interface TokensClient {
  list(): Promise<AccessToken[]>;
  /** The secret comes back once, here: it cannot be shown again. */
  create(name: string, scope: TokenScope): Promise<AccessTokenCreated>;
  remove(tokenId: string): Promise<void>;
}

const SCOPES: readonly TokenScope[] = ['read', 'write', 'full'];

export function toToken(v: unknown): AccessToken | null {
  if (!isRec(v)) return null;
  const tokenId = id(v.id);
  const scope = oneOf(v.scope, SCOPES);
  if (tokenId === null || scope === null) return null;
  return { id: tokenId, name: str(v.name), scope, createdAt: num(v.createdAt), lastUsed: num(v.lastUsed) };
}

function toCreated(v: unknown): AccessTokenCreated | null {
  if (!isRec(v)) return null;
  const token = toToken(v.token);
  const secret = v.secret;
  if (!token || typeof secret !== 'string' || !secret.startsWith(TOKEN_PREFIX) || secret.length <= TOKEN_PREFIX.length) return null;
  return { token, secret };
}

export function tokensClient(wire: Wire): TokensClient {
  return {
    async list() {
      const a = await wire.json('GET', 'tokens');
      return expect(a, list(record(a).tokens, toToken));
    },
    async create(name, scope) {
      const a = await wire.json('POST', 'tokens', { name, scope });
      return expect(a, toCreated(a.body));
    },
    async remove(tokenId) {
      await wire.json('DELETE', `tokens/${seg(tokenId)}`);
    },
  };
}
