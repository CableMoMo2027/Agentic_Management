import { UuidSchema } from '@agentic-management/contracts';
import type { Logger } from '@agentic-management/observability';
import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, SignJWT } from 'jose';
import { ProblemException } from './problem.js';

export const AUTH_CONFIG_TOKEN = Symbol('AUTH_CONFIG_TOKEN');
export const API_LOGGER_TOKEN = Symbol('API_LOGGER_TOKEN');

export interface JwtAuthConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly hmacSecret: Uint8Array;
}

export interface AuthenticatedPrincipal {
  readonly principalId: string;
  readonly issuer: string;
  readonly subject: string;
}

export interface AuthenticatedFastifyRequest extends FastifyRequest {
  principal?: AuthenticatedPrincipal;
}

export function issueLocalDevelopmentToken(
  principalId: string,
  config: JwtAuthConfig,
  expiresAt: number,
): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .setSubject(UuidSchema.parse(principalId))
    .setIssuedAt()
    .setExpirationTime(expiresAt)
    .sign(config.hmacSecret);
}

export async function verifyBearerJwt(
  authHeader: string | undefined,
  config: JwtAuthConfig,
): Promise<AuthenticatedPrincipal> {
  if (!authHeader?.startsWith('Bearer ')) {
    throw new ProblemException({
      type: 'urn:agentic:problem:unauthorized',
      title: 'Authentication required',
      status: 401,
      category: 'security',
      code: 'AUTH_MISSING_BEARER',
      retriable: false,
    });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    throw new ProblemException({
      type: 'urn:agentic:problem:unauthorized',
      title: 'Authentication required',
      status: 401,
      category: 'security',
      code: 'AUTH_EMPTY_BEARER',
      retriable: false,
    });
  }

  try {
    const { payload } = await jwtVerify(token, config.hmacSecret, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ['HS256'],
    });
    const sub = UuidSchema.safeParse(payload.sub);
    if (!sub.success || typeof payload.iss !== 'string') {
      throw new Error('Invalid token subject or issuer claim');
    }
    return {
      principalId: sub.data,
      issuer: payload.iss,
      subject: sub.data,
    };
  } catch {
    throw new ProblemException({
      type: 'urn:agentic:problem:unauthorized',
      title: 'Invalid or expired authentication token',
      status: 401,
      category: 'security',
      code: 'AUTH_INVALID_TOKEN',
      retriable: false,
    });
  }
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: JwtAuthConfig,
    @Inject(API_LOGGER_TOKEN) private readonly logger: Logger,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedFastifyRequest>();
    try {
      req.principal = await verifyBearerJwt(req.headers.authorization, this.config);
      return true;
    } catch (err) {
      this.logger.warn(
        {
          event: 'auth.denied',
          authorization: req.headers.authorization,
          method: req.method,
          url: req.url,
        },
        'Rejected unauthorized API request',
      );
      throw err;
    }
  }
}
