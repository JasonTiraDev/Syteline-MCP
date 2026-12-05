import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { parseProfile, PROFILE_NAMES } from './policy.js';

/**
 * OAuth resource-server mode: callers bring an access token from the site's identity provider
 * (Entra ID, Okta, Infor OS / Ming.le, Keycloak, ...). The server checks it against the provider's
 * signing keys, issuer, audience and expiry, names the user from its claims, and picks the
 * user's access profile from their roles or groups.
 *
 * How SyteLine is then reached (SYTELINE_OAUTH_SYTELINE):
 * - `exchange`: the user's token is exchanged at the identity provider for a token SyteLine accepts
 *   (RFC 8693 token exchange, or Entra ID's on-behalf-of grant), so SyteLine applies the person's own
 *   rights. The MCP specification forbids passing the user's token on as it is ("token passthrough"):
 *   it was issued for this server, not for SyteLine.
 * - `service`: one SyteLine service login is shared. SyteLine sees the service user; the access
 *   profile, the audit log and the server's instructions see the person.
 */
export interface OAuthOptions {
  issuer: string;
  jwksUrl?: string;
  /** The token's `aud` must contain one of these. Defaults to the public URL of the MCP endpoint. */
  audience: string[];
  requiredScopes: string[];
  /** Claims tried in order for the user's name. */
  userClaims: string[];
  /** Claims holding the user's roles or groups. */
  rolesClaims: string[];
  /** Role → profile, strongest first: the first role the user holds decides. */
  profileMap: Array<{ role: string; profile: string }>;
  /** Profile for a signed-in user with none of the mapped roles; undefined refuses them. */
  defaultProfile?: string;
  syteline: 'exchange' | 'service';
  exchange?: ExchangeOptions;
  /** Public URL of the MCP endpoint, as clients reach it. */
  publicUrl: URL;
  algorithms: string[];
}

export interface ExchangeOptions {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** `token-exchange` (RFC 8693) or `on-behalf-of` (Entra ID's jwt-bearer grant). */
  grant: 'token-exchange' | 'on-behalf-of';
  scope?: string;
  audience?: string;
}

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

export function loadOAuthOptions(env: NodeJS.ProcessEnv, mcpPath: string): OAuthOptions {
  const issuer = env.SYTELINE_OAUTH_ISSUER?.trim();
  if (!issuer) throw new Error('SYTELINE_HTTP_AUTH=oauth needs SYTELINE_OAUTH_ISSUER, the identity provider\'s issuer URL.');
  const publicBase = env.SYTELINE_HTTP_PUBLIC_URL?.trim();
  if (!publicBase) throw new Error('SYTELINE_HTTP_AUTH=oauth needs SYTELINE_HTTP_PUBLIC_URL, the address clients use to reach this server (e.g. https://mcp.example.com).');
  const publicUrl = new URL(mcpPath, publicBase.endsWith('/') ? publicBase : `${publicBase}/`);
  const insecure = /^(1|true|yes)$/i.test(env.SYTELINE_OAUTH_ALLOW_HTTP_ISSUER ?? '');
  for (const [name, value] of [['SYTELINE_OAUTH_ISSUER', issuer], ['SYTELINE_OAUTH_JWKS_URL', env.SYTELINE_OAUTH_JWKS_URL]] as const) {
    if (value && !value.startsWith('https://') && !insecure) {
      throw new Error(`${name} must be an https:// URL (set SYTELINE_OAUTH_ALLOW_HTTP_ISSUER=true only for local testing).`);
    }
  }
  const profileMap = list(env.SYTELINE_OAUTH_PROFILE_MAP).map((pair) => {
    const at = pair.lastIndexOf('=');
    const role = pair.slice(0, at).trim();
    const profile = pair.slice(at + 1).trim();
    if (at <= 0 || !parseProfile(profile)) {
      throw new Error(`SYTELINE_OAUTH_PROFILE_MAP entry "${pair}" must be role=profile, with a profile of ${PROFILE_NAMES}.`);
    }
    return { role, profile };
  });
  const defaultProfile = env.SYTELINE_OAUTH_DEFAULT_PROFILE?.trim() || undefined;
  if (defaultProfile && !parseProfile(defaultProfile)) throw new Error(`SYTELINE_OAUTH_DEFAULT_PROFILE "${defaultProfile}" is not a known profile.`);
  if (!profileMap.length && !defaultProfile) {
    throw new Error('Set SYTELINE_OAUTH_PROFILE_MAP (role=profile pairs) or SYTELINE_OAUTH_DEFAULT_PROFILE, so the server knows what each signed-in user may do.');
  }
  const syteline = (env.SYTELINE_OAUTH_SYTELINE?.trim() || 'service') as OAuthOptions['syteline'];
  if (!['exchange', 'service'].includes(syteline)) throw new Error('SYTELINE_OAUTH_SYTELINE must be service or exchange.');
  let exchange: ExchangeOptions | undefined;
  if (syteline === 'exchange') {
    const tokenUrl = env.SYTELINE_OAUTH_EXCHANGE_TOKEN_URL?.trim();
    const clientId = env.SYTELINE_OAUTH_EXCHANGE_CLIENT_ID?.trim();
    const clientSecret = env.SYTELINE_OAUTH_EXCHANGE_CLIENT_SECRET;
    if (!tokenUrl || !clientId || !clientSecret) {
      throw new Error('SYTELINE_OAUTH_SYTELINE=exchange needs SYTELINE_OAUTH_EXCHANGE_TOKEN_URL, SYTELINE_OAUTH_EXCHANGE_CLIENT_ID and SYTELINE_OAUTH_EXCHANGE_CLIENT_SECRET.');
    }
    if (!tokenUrl.startsWith('https://') && !insecure) throw new Error('SYTELINE_OAUTH_EXCHANGE_TOKEN_URL must be an https:// URL.');
    const grant = (env.SYTELINE_OAUTH_EXCHANGE_GRANT?.trim() || 'token-exchange') as ExchangeOptions['grant'];
    if (!['token-exchange', 'on-behalf-of'].includes(grant)) throw new Error('SYTELINE_OAUTH_EXCHANGE_GRANT must be token-exchange or on-behalf-of.');
    exchange = {
      tokenUrl,
      clientId,
      clientSecret,
      grant,
      scope: env.SYTELINE_OAUTH_EXCHANGE_SCOPE?.trim() || undefined,
      audience: env.SYTELINE_OAUTH_EXCHANGE_AUDIENCE?.trim() || undefined
    };
    if (grant === 'on-behalf-of' && !exchange.scope) throw new Error('The on-behalf-of grant needs SYTELINE_OAUTH_EXCHANGE_SCOPE, the downstream API scope.');
  }
  return {
    issuer,
    jwksUrl: env.SYTELINE_OAUTH_JWKS_URL?.trim() || undefined,
    // With and without a trailing slash: the MCP spec asks servers to be lenient about it.
    audience: [...new Set((list(env.SYTELINE_OAUTH_AUDIENCE).length ? list(env.SYTELINE_OAUTH_AUDIENCE) : [publicUrl.href]).flatMap((a) => (/^https?:/.test(a) ? [a.replace(/\/+$/, ''), `${a.replace(/\/+$/, '')}/`] : [a])))],
    requiredScopes: list(env.SYTELINE_OAUTH_SCOPES),
    userClaims: list(env.SYTELINE_OAUTH_USER_CLAIM ?? 'preferred_username,upn,email,unique_name,sub'),
    rolesClaims: list(env.SYTELINE_OAUTH_ROLES_CLAIM ?? 'roles,groups'),
    profileMap,
    defaultProfile,
    syteline,
    exchange,
    publicUrl,
    algorithms: list(env.SYTELINE_OAUTH_ALGORITHMS ?? 'RS256,RS384,RS512,PS256,PS384,PS512,ES256,ES384,ES512,EdDSA')
  };
}

/** RFC 9728 Protected Resource Metadata, so MCP clients find the identity provider by themselves. */
export function protectedResourceMetadata(options: OAuthOptions) {
  return {
    resource: options.publicUrl.href,
    authorization_servers: [options.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: options.requiredScopes.length ? options.requiredScopes : undefined,
    resource_name: 'SyteLine ERP'
  };
}

export function profileFor(options: OAuthOptions, roles: string[]): string | undefined {
  const held = new Set(roles.map((r) => r.toLowerCase()));
  return options.profileMap.find((m) => held.has(m.role.toLowerCase()))?.profile ?? options.defaultProfile;
}

const asList = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : typeof value === 'string' && value ? value.split(/[\s,]+/).filter(Boolean) : [];

/** Checks tokens against the identity provider's published keys (JWKS), found through its discovery document. */
export function createJwtVerifier(options: OAuthOptions, fetchImpl: typeof fetch = globalThis.fetch): OAuthTokenVerifier {
  let keys: Promise<JWTVerifyGetKey> | undefined;
  const discover = async (): Promise<JWTVerifyGetKey> => {
    let jwksUri = options.jwksUrl;
    if (!jwksUri) {
      const base = options.issuer.replace(/\/+$/, '');
      for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
        const response = await fetchImpl(`${base}${path}`).catch(() => undefined);
        if (response?.ok) {
          jwksUri = ((await response.json()) as { jwks_uri?: string }).jwks_uri;
          if (jwksUri) break;
        }
      }
      if (!jwksUri) throw new Error(`Could not find the signing keys (jwks_uri) of ${options.issuer}. Set SYTELINE_OAUTH_JWKS_URL.`);
    }
    return createRemoteJWKSet(new URL(jwksUri), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
  };

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      keys ??= discover().catch((error) => {
        keys = undefined; // try discovery again on the next request
        throw new OAuthError(OAuthErrorCode.ServerError, `Identity provider unavailable: ${error instanceof Error ? error.message : String(error)}`);
      });
      const getKey = await keys;
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, getKey, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: options.algorithms,
          clockTolerance: 60
        }));
      } catch (error) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, `The access token was not accepted: ${error instanceof Error ? error.message : String(error)}`);
      }
      const claims = payload as Record<string, unknown>;
      const user = options.userClaims.map((c) => claims[c]).find((v): v is string => typeof v === 'string' && v.length > 0);
      if (!user) throw new OAuthError(OAuthErrorCode.InvalidToken, `The access token names no user (looked for ${options.userClaims.join(', ')}).`);
      const roles = options.rolesClaims.flatMap((c) => asList(claims[c]));
      // Entra ID leaves out `groups` when a user has too many and points to Graph instead ("overage").
      const names = claims._claim_names as Record<string, unknown> | undefined;
      if (names && 'groups' in names && !roles.length) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'The token lists too many groups to include them (group overage). Use app roles (the roles claim) or a groups filter in the identity provider.');
      }
      return {
        token,
        clientId: String(claims.azp ?? claims.client_id ?? claims.appid ?? ''),
        scopes: [...asList(claims.scope), ...asList(claims.scp)],
        expiresAt: payload.exp,
        resource: options.publicUrl,
        extra: { user, roles }
      };
    }
  };
}

/**
 * Swaps a user's token, issued for this server, for one issued for SyteLine (ION API), and caches it
 * until shortly before it expires. Never sends the user's token to SyteLine itself.
 */
export function createTokenExchanger(options: ExchangeOptions, fetchImpl: typeof fetch = globalThis.fetch) {
  const cache = new Map<string, { token: string; expiresAt: number }>();
  return async (userToken: string, cacheKey: string): Promise<string> => {
    const now = Date.now();
    const hit = cache.get(cacheKey);
    if (hit && hit.expiresAt - 60_000 > now) return hit.token;
    const body = new URLSearchParams(
      options.grant === 'on-behalf-of'
        ? { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: userToken, requested_token_use: 'on_behalf_of', scope: options.scope ?? '' }
        : {
            grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
            subject_token: userToken,
            subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
            requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
            ...(options.scope ? { scope: options.scope } : {}),
            ...(options.audience ? { audience: options.audience } : {})
          }
    );
    const response = await fetchImpl(options.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`).toString('base64')}`
      },
      body
    });
    const result = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!response.ok || !result.access_token) {
      throw new OAuthError(
        OAuthErrorCode.InvalidToken,
        `The identity provider would not exchange the token for SyteLine access: ${result.error_description ?? result.error ?? `HTTP ${response.status}`}`
      );
    }
    for (const [key, entry] of cache) if (entry.expiresAt <= now) cache.delete(key);
    cache.set(cacheKey, { token: result.access_token, expiresAt: now + (result.expires_in ?? 300) * 1000 });
    return result.access_token;
  };
}
