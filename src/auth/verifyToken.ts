import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import type { Principal } from '../domain/types.js';
import { AppError } from '../lib/errors.js';

const claimsSchema = z.object({
  sub: z.string().min(1),
  role: z.enum(['sales_engineer', 'channel_partner', 'administrator']),
  country: z.string().length(2),
  customer_group: z.string().min(1).default('standard'),
});

export interface TokenVerifier {
  verify(token: string): Promise<Principal>;
}

/**
 * Validates an access token the way a resource server should: signature against the issuer's
 * JWKS, issuer, audience, expiry (with small clock skew) and an explicit algorithm allow-list,
 * then maps the claims onto a Principal. Unknown roles are rejected, never defaulted.
 */
export function createTokenVerifier(options: {
  issuer: string;
  audience: string;
  jwksUrl?: string;
  keySet?: JWTVerifyGetKey;
}): TokenVerifier {
  const keySet = options.keySet ?? createRemoteJWKSet(new URL(options.jwksUrl!), { cooldownDuration: 30_000 });
  return {
    async verify(token: string): Promise<Principal> {
      try {
        const { payload } = await jwtVerify(token, keySet, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ['RS256'],
          clockTolerance: 30,
          requiredClaims: ['exp', 'iat', 'sub'],
        });
        const claims = claimsSchema.parse(payload);
        return {
          userId: claims.sub,
          role: claims.role,
          country: claims.country.toUpperCase(),
          customerGroup: claims.customer_group,
          token,
        };
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) throw new AppError(401, 'token_expired', 'Access token has expired');
        if (error instanceof z.ZodError) throw new AppError(403, 'invalid_claims', 'Token is missing required claims');
        throw new AppError(401, 'invalid_token', 'Access token is not valid');
      }
    },
  };
}

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

export function requireAuth(verifier: TokenVerifier) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      next(new AppError(401, 'missing_token', 'Bearer token required'));
      return;
    }
    try {
      req.principal = await verifier.verify(header.slice('Bearer '.length));
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function principalOf(req: Request): Principal {
  if (!req.principal) throw new AppError(401, 'missing_token', 'Not authenticated');
  return req.principal;
}
