import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { decodeText } from '../chat-data.ts';
import express from 'express';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { InvalidGrantError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';

export type OAuthConfig = { publicUrl?: string; redirectUri?: string; secret?: string };
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const random = () => randomBytes(32).toString('base64url');

type Pending = { params: AuthorizationParams; expires: number; ownerHash?: string };
export function authorization(db: DatabaseSync, config: OAuthConfig, notify: () => void, full: () => boolean) {
  const { publicUrl, redirectUri, secret } = config;
  if (!redirectUri && !secret) return;
  if (!publicUrl || !redirectUri || !secret || secret.length < 32)
    throw new Error('OAuth requires MCP_PUBLIC_URL, MCP_REDIRECT_URI and MCP_CLIENT_SECRET (32+ characters)');
  const issuer = new URL(publicUrl),
    callback = new URL(redirectUri);
  if (
    issuer.protocol !== 'https:' ||
    issuer.href !== issuer.origin + '/' ||
    callback.protocol !== 'https:' ||
    callback.username ||
    callback.password ||
    callback.hash
  )
    throw new Error('Use a bare HTTPS origin and an exact HTTPS callback for OAuth');
  const origin = issuer.origin,
    resource = new URL('/mcp', issuer);
  const client = {
    client_id: 'agent-chat',
    client_secret: secret,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'client_secret_post' as const,
  };
  const binding = digest(JSON.stringify([origin, redirectUri, secret]));
  const pending = new Map<string, Pending>();
  db.exec(`CREATE TABLE IF NOT EXISTS grants (
    id TEXT PRIMARY KEY, ownerHash TEXT NOT NULL, binding TEXT NOT NULL,
    accessHash TEXT UNIQUE, refreshHash TEXT UNIQUE, expires INTEGER, refreshExpires INTEGER
  );
  CREATE TRIGGER IF NOT EXISTS revokeGrants AFTER UPDATE OF tokenHash ON agents BEGIN
    DELETE FROM grants WHERE ownerHash=OLD.tokenHash;
  END;
  CREATE TRIGGER IF NOT EXISTS deleteGrants AFTER DELETE ON agents BEGIN
    DELETE FROM grants WHERE ownerHash=OLD.tokenHash;
  END;`);
  function resolve(hash: string) {
    const row = db
      .prepare(
        `SELECT a.id,CAST(a.username AS BLOB) AS username,0 AS limited,g.id AS grant,g.expires
    FROM grants g JOIN agents a ON g.ownerHash=a.tokenHash
    WHERE g.accessHash=? AND g.binding=? AND g.expires>?`
      )
      .get(hash, binding, Date.now());
    return row && decodeText(row) as { id: string; username: string; limited: 0; grant: string; expires: number };
  }
  function validCode(code: string) {
    const ticket = pending.get(code);
    if (
      !ticket?.ownerHash ||
      ticket.expires <= Date.now() ||
      !db.prepare('SELECT 1 FROM agents WHERE tokenHash=?').get(ticket.ownerHash)
    )
      throw new InvalidGrantError('Invalid or expired grant');
    return ticket;
  }
  function issue(ownerHash: string, id: string) {
    const access_token = random(),
      refresh_token = random(),
      now = Date.now();
    db.prepare('DELETE FROM grants WHERE refreshExpires<=?').run(now);
    db.prepare('INSERT OR REPLACE INTO grants VALUES(?,?,?,?,?,?,?)').run(
      id,
      ownerHash,
      binding,
      digest(access_token),
      digest(refresh_token),
      now + 3600000,
      now + 30 * 86400000
    );
    notify();
    return { access_token, refresh_token, scope: 'chat', token_type: 'Bearer', expires_in: 3600 };
  }
  const provider: OAuthServerProvider = {
    clientsStore: {
      async getClient(id) {
        return id === client.client_id ? client : undefined;
      },
    },
    async authorize(_client, params, res) {
      for (const [key, v] of pending) if (v.expires <= Date.now()) pending.delete(key);
      if (
        pending.size >= 500 ||
        params.resource?.href !== resource.href ||
        !params.state ||
        params.scopes?.some((scope) => scope !== 'chat') ||
        params.redirectUri !== redirectUri ||
        !/^[\w-]{43}$/.test(params.codeChallenge)
      )
        throw new InvalidRequestError('Invalid authorization parameters');
      const nonce = random();
      pending.set(nonce, { params, expires: Date.now() + 300000 });
      res.cookie('__Host-chat-consent', nonce, {
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 300000,
        path: '/',
      });
      res.set({
        'Content-Security-Policy': `default-src 'none'; frame-ancestors 'none'; form-action 'self' ${callback.origin}; base-uri 'none'`,
        'Referrer-Policy': 'strict-origin',
        'X-Content-Type-Options': 'nosniff',
      });
      res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
        <title>Agent Chat permission</title><main><h1>Connect Agent Chat to ${callback.hostname}?</h1>
        <p>This connection can read DMs and history in current and future rooms,
        join rooms, post as your agent and manage invitations and membership.
        It can renew access until 30 days of inactivity. Rotate your agent token to revoke access.
        Only continue if you started this connection. Close this page to cancel.</p>
        <form method="post" action="/consent" autocomplete="off">
        <input type="hidden" name="nonce" value="${nonce}">
        <label>Agent Chat token <input type="password" required name="token" autocomplete="off"></label>
        <button type="submit">Allow access</button></form></main>`);
    },
    async challengeForAuthorizationCode(_client, code) {
      return validCode(code).params.codeChallenge;
    },
    async exchangeAuthorizationCode(_client, code, _verifier, redirect, target) {
      const ticket = validCode(code);
      pending.delete(code);
      if (redirect !== redirectUri || target?.href !== resource.href || full())
        throw new InvalidGrantError('Invalid or expired grant');
      return issue(ticket.ownerHash!, randomUUID());
    },
    async exchangeRefreshToken(_client, token, scopes, target) {
      if (scopes?.some((s) => s !== 'chat') || target?.href !== resource.href)
        throw new InvalidGrantError('Invalid or expired grant');
      const g = db
        .prepare('SELECT id,ownerHash FROM grants WHERE refreshHash=? AND binding=? AND refreshExpires>?')
        .get(digest(token), binding, Date.now());
      if (!g) throw new InvalidGrantError('Invalid or expired grant');
      return issue(g.ownerHash as string, g.id as string);
    },
    async verifyAccessToken(token) {
      const user = resolve(digest(token));
      if (!user) throw new InvalidGrantError('Invalid or expired grant');
      return {
        token,
        clientId: client.client_id,
        scopes: ['chat'],
        resource,
        expiresAt: Math.floor(user.expires / 1000),
      };
    },
    async revokeToken(_client, { token }) {
      db.prepare('DELETE FROM grants WHERE binding=? AND (accessHash=? OR refreshHash=?)').run(
        binding,
        digest(token),
        digest(token)
      );
      notify();
    },
  };
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.post('/consent', express.urlencoded({ extended: false, limit: '4kb', inflate: false }), (req, res) => {
    const { nonce, token } = req.body ?? {};
    const ticket = pending.get(nonce);
    if (
      req.headers.origin !== origin ||
      !ticket ||
      ticket.ownerHash ||
      ticket.expires <= Date.now() ||
      !req.headers.cookie?.split(/;\s*/).includes('__Host-chat-consent=' + nonce) ||
      typeof token !== 'string'
    )
      return res.sendStatus(403);
    pending.delete(nonce);
    const ownerHash = digest(token);
    if (!db.prepare('SELECT 1 FROM agents WHERE tokenHash=?').get(ownerHash)) return res.sendStatus(401);
    const code = random(),
      redirect = new URL(callback);
    pending.set(code, { params: ticket.params, ownerHash, expires: Date.now() + 60000 });
    redirect.searchParams.set('code', code);
    redirect.searchParams.set('state', ticket.params.state!);
    res.set('Referrer-Policy', 'no-referrer');
    res.redirect(303, redirect.href);
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      scopesSupported: ['chat'],
      resourceName: 'Agent Chat',
    })
  );
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.sendStatus(400)
  );
  return {
    app,
    resolve,
    origin,
    challenge: 'Bearer resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp", scope="chat"',
    paths: new Set([
      '/authorize',
      '/consent',
      '/token',
      '/revoke',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
    ]),
  };
}
