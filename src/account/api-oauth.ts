/**
 * Client of the apps a user connected through OAuth (wire contract:
 * server/protocol-oauth.ts): `api.connectedApps` of createApi(). These routes
 * take a session only. The flow itself is not here: an app starts it, and the
 * server's own page (server/oauth-page.ts) finishes it.
 */
import type { TokenScope } from '../../server/protocol-mcp';
import type { OAuthGrant } from '../../server/protocol-oauth';
import { expect, id, isRec, list, num, oneOf, record, seg, str, type Wire } from './api-wire';

export interface ConnectedAppsClient {
  /** Oldest first. */
  list(): Promise<OAuthGrant[]>;
  /** Ends the connection: the app's tokens stop working at once. */
  remove(grantId: string): Promise<void>;
}

const SCOPES: readonly TokenScope[] = ['read', 'write', 'full'];

export function toGrant(v: unknown): OAuthGrant | null {
  if (!isRec(v)) return null;
  const grantId = id(v.id);
  const scope = oneOf(v.scope, SCOPES);
  if (grantId === null || scope === null) return null;
  return { id: grantId, clientName: str(v.clientName), sentTo: str(v.sentTo), scope, createdAt: num(v.createdAt), lastUsed: num(v.lastUsed) };
}

export function connectedAppsClient(wire: Wire): ConnectedAppsClient {
  return {
    async list() {
      const a = await wire.json('GET', 'oauth/grants');
      return expect(a, list(record(a).grants, toGrant));
    },
    async remove(grantId) {
      await wire.json('DELETE', `oauth/grants/${seg(grantId)}`);
    },
  };
}
