import express, { type Router } from 'express';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';
import type { Role } from '../domain/types.js';

export interface MockIdp {
  router: Router;
  issue(claims: TokenRequest): Promise<string>;
}

export interface TokenRequest {
  sub?: string;
  role: Role;
  country?: string;
  customerGroup?: string;
  /** Seconds until expiry. Negative values make an already-expired token (for tests). */
  expiresIn?: number;
  audience?: string;
  issuer?: string;
}

/**
 * A stand-in for the customer's OpenID Connect provider: RS256 key pair, discovery document,
 * JWKS endpoint and a dev-only endpoint that mints tokens with role and country claims.
 */
export async function createMockIdp(issuerUrl: string, defaultAudience: string): Promise<MockIdp> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const kid = 'mock-key-1';
  const publicJwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };

  const issue = (request: TokenRequest) => signToken(privateKey, kid, issuerUrl, defaultAudience, request);

  const router = express.Router();
  router.get('/.well-known/openid-configuration', (_req, res) => {
    res.json({
      issuer: issuerUrl,
      jwks_uri: `${issuerUrl}/.well-known/jwks.json`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
  });
  router.get('/.well-known/jwks.json', (_req, res) => {
    res.json({ keys: [publicJwk] });
  });
  // Dev-only convenience: mint a token for a given role. Never exists in a real IdP.
  router.post('/token', express.json(), async (req, res) => {
    const body = req.body as Partial<TokenRequest>;
    const roles: Role[] = ['sales_engineer', 'channel_partner', 'administrator'];
    if (!body.role || !roles.includes(body.role)) {
      res.status(400).json({ error: `role must be one of ${roles.join(', ')}` });
      return;
    }
    res.json({ access_token: await issue(body as TokenRequest), token_type: 'Bearer' });
  });

  return { router, issue };
}

async function signToken(
  key: CryptoKey,
  kid: string,
  issuerUrl: string,
  defaultAudience: string,
  request: TokenRequest,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    role: request.role,
    country: request.country ?? 'DE',
    customer_group: request.customerGroup ?? 'standard',
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setSubject(request.sub ?? `user-${request.role}`)
    .setIssuer(request.issuer ?? issuerUrl)
    .setAudience(request.audience ?? defaultAudience)
    .setIssuedAt(now)
    .setExpirationTime(now + (request.expiresIn ?? 3600))
    .sign(key);
}
