/**
 * Client of pooled API keys and LaTeX figures (wire contract:
 * server/protocol-ai.ts): `api.keys` and `api.latex` of createApi(). The AI
 * proxy itself (POST /api/ai/v1/messages) is spoken by the Anthropic SDK in
 * src/solve/, not through this client.
 */
import type { KeyGrant, KeyGrantState, PoolStatus, PooledKey, Spend, SpendLimits } from '../../server/protocol-ai';
import { toAiTools } from './api-sharing';
import { badResponse, expect, id, isRec, list, num, record, seg, str, toPublicUser, type Wire } from './api-wire';

export interface KeysClient {
  /** The organization's shared keys and the caller's pool. */
  list(orgId: string): Promise<{ keys: PooledKey[]; pool: PoolStatus }>;
  add(orgId: string, key: { readonly label: string; readonly apiKey: string; readonly limits: SpendLimits }): Promise<PooledKey>;
  update(
    orgId: string,
    keyId: string,
    patch: { readonly label?: string; readonly apiKey?: string; readonly limits?: SpendLimits; readonly enabled?: boolean },
  ): Promise<PooledKey>;
  remove(orgId: string, keyId: string): Promise<void>;
  /** One per active member (the key's owner only). */
  grants(orgId: string, keyId: string): Promise<KeyGrant[]>;
  /** limits null = the key's defaults. */
  setGrant(orgId: string, keyId: string, userId: string, grant: { readonly enabled: boolean; readonly limits: SpendLimits | null }): Promise<KeyGrant>;
  /** What the caller can still spend in that organization. */
  pool(orgId: string): Promise<PoolStatus>;
}

/** LaTeX compiles can take a while on a small server. */
const LATEX_TIMEOUT_MS = 60_000;
const PDF_MAGIC = '%PDF-';

function cents(v: unknown): number | null | undefined {
  if (v === null) return null;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** Each window must be a number or null: a broken limit is never read as "no limit". */
export function toLimits(v: unknown): SpendLimits | null {
  if (!isRec(v)) return null;
  const dailyCents = cents(v.dailyCents);
  const weeklyCents = cents(v.weeklyCents);
  const monthlyCents = cents(v.monthlyCents);
  if (dailyCents === undefined || weeklyCents === undefined || monthlyCents === undefined) return null;
  return { dailyCents, weeklyCents, monthlyCents };
}

function toSpend(v: unknown): Spend {
  const s = isRec(v) ? v : {};
  return { day: num(s.day), week: num(s.week), month: num(s.month) };
}

function toGrantState(v: unknown): KeyGrantState | null {
  if (!isRec(v) || typeof v.enabled !== 'boolean') return null;
  const limits = toLimits(v.limits);
  return limits ? { enabled: v.enabled, limits, spent: toSpend(v.spent) } : null;
}

export function toPooledKey(v: unknown): PooledKey | null {
  if (!isRec(v)) return null;
  const keyId = id(v.id);
  const owner = toPublicUser(v.owner);
  const limits = toLimits(v.limits);
  const you = toGrantState(v.you);
  if (keyId === null || !owner || !limits || !you || typeof v.enabled !== 'boolean') return null;
  return {
    id: keyId,
    label: str(v.label),
    owner,
    mine: v.mine === true,
    enabled: v.enabled,
    hint: str(v.hint).slice(0, 8),
    limits,
    you,
    total: isRec(v.total) ? toSpend(v.total) : null,
    createdAt: num(v.createdAt),
  };
}

function toGrant(v: unknown): KeyGrant | null {
  const state = toGrantState(v);
  if (!state || !isRec(v)) return null;
  const user = toPublicUser(v.user);
  return user ? { ...state, user, custom: v.custom === true } : null;
}

export function toPool(v: unknown): PoolStatus | null {
  if (!isRec(v)) return null;
  const orgId = id(v.orgId);
  const limits = toLimits(v.limits);
  if (orgId === null || !limits) return null;
  return {
    orgId,
    keys: num(v.keys),
    limits,
    spent: toSpend(v.spent),
    available: v.available === true,
    tools: toAiTools(v.tools),
  };
}

export function keysClient(wire: Wire): KeysClient {
  const keys = (orgId: string, rest = ''): string => `orgs/${seg(orgId)}/keys${rest ? `/${rest}` : ''}`;
  const pooled = async (method: string, path: string, body: unknown): Promise<PooledKey> => {
    const a = await wire.json(method, path, body);
    return expect(a, toPooledKey(a.body));
  };
  return {
    async list(orgId) {
      const a = await wire.json('GET', keys(orgId));
      const b = record(a);
      return { keys: expect(a, list(b.keys, toPooledKey)), pool: expect(a, toPool(b.pool)) };
    },
    add: (orgId, key) => pooled('POST', keys(orgId), { label: key.label, apiKey: key.apiKey, limits: key.limits }),
    update: (orgId, keyId, patch) => pooled('PATCH', keys(orgId, seg(keyId)), patch),
    async remove(orgId, keyId) {
      await wire.json('DELETE', keys(orgId, seg(keyId)));
    },
    async grants(orgId, keyId) {
      const a = await wire.json('GET', keys(orgId, `${seg(keyId)}/grants`));
      return expect(a, list(record(a).grants, toGrant));
    },
    async setGrant(orgId, keyId, userId, grant) {
      const a = await wire.json('PUT', keys(orgId, `${seg(keyId)}/grants/${seg(userId)}`), { enabled: grant.enabled, limits: grant.limits });
      return expect(a, toGrant(a.body));
    },
    async pool(orgId) {
      const a = await wire.json('GET', `ai/pool?org=${seg(orgId)}`);
      return expect(a, toPool(a.body));
    },
  };
}

/** POST /api/latex: the compiled figure as an application/pdf Blob. */
export function latexClient(wire: Wire): (source: string) => Promise<Blob> {
  return (source) =>
    wire.send(
      'POST',
      'latex',
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ source }) },
      LATEX_TIMEOUT_MS,
      async (res) => {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const head = String.fromCharCode(...bytes.subarray(0, PDF_MAGIC.length));
        if (head !== PDF_MAGIC) throw badResponse(res.status);
        return new Blob([bytes], { type: 'application/pdf' });
      },
    );
}
