import {
  assertHolds,
  holds,
  PermissionDeniedError,
  type PlatformPrincipal,
  type Principal,
} from '@integr8/core';
import { AuthError, InvalidTokenError, type LiveSession, SessionRevokedError } from '@integr8/auth';
import { getPlatformDataSource } from '@integr8/db';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Services } from './composition.js';
import { type ApiConfig, clientUpdateUrl, corsOrigins } from './config.js';
import { registerCors } from './http/cors.js';
import { LocalDiskStorage, LOCAL_MEDIA_PREFIX } from './media/local-disk.js';
import { assessClientVersion, outdatedClientError } from './http/client-version.js';
import {
  ApiError,
  badRequest,
  forbidden,
  internal,
  isClientError,
  notFound,
  unauthorised,
  validationError,
} from './http/errors.js';
import { withIdempotency } from './http/idempotency.js';
import { createLogger, type Logger, principalContext } from './http/logger.js';
import { createRateLimiter } from './http/rate-limit.js';
import { assertTenantServable, assertTenantWritable } from './http/suspension.js';
import { trustEdgeOnly } from './http/trust-proxy.js';
import { assertFeatureEnabled } from './http/features.js';
import type {
  AnyRoute,
  ClientApp,
  PlatformRequestContext,
  PublicRequestContext,
  RequestContext,
} from './http/routes.js';
import { assertWithinSessionScope } from './http/session-scope.js';
import { openDuringReopen, setupReachOf, setupRoutesOnly } from './platform/setup-phase.js';
import { captureException } from './observability/sentry.js';

/**
 * The request pipeline.
 *
 * Ordered so that the cheapest rejection happens first and nothing expensive
 * runs for a request that was never going to be served:
 *
 *   1. context and request id  — so everything after it can be traced
 *   2. client version          — an unsupported build is told once, clearly
 *   3. per-IP rate limit       — before any database work
 *   4. validation              — before authentication, so a malformed request
 *                                is not also an authentication attempt
 *   5. authentication          — verify the token
 *   6. permission              — the matrix from @integr8/core
 *   7. per-tenant rate limit   — one noisy company must not starve another
 *   8. idempotency             — claim the key, then run the handler
 *
 * Validation before authentication is worth a word. It means an anonymous
 * caller can learn that a body is malformed, which is not a secret; the reverse
 * order would make every schema change a potential authentication oracle.
 */

export interface BuildServerOptions {
  config: ApiConfig;
  services: Services;
  routes: readonly AnyRoute[];
  logger?: Logger;
}

/**
 * The methods that change something.
 *
 * GET and HEAD are reads by definition; everything else is treated as a write
 * whatever the handler actually does, because guessing the other way round is
 * how a read-only company keeps writing.
 */
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function buildServer(options: BuildServerOptions): FastifyInstance {
  const { config, services, routes } = options;
  const logger =
    options.logger ??
    createLogger({
      level: config.APP_ENV === 'test' ? 'error' : 'info',
      service: 'integr8-api',
      release: config.API_RELEASE,
    });

  const app = Fastify({
    // Our own logger: Fastify's is excellent and does not know about tenants,
    // principals or impersonation, which are the fields that make a log line
    // answerable here.
    logger: false,
    genReqId: () => randomUUID(),
    bodyLimit: config.API_MAX_BODY_BYTES,
    disableRequestLogging: true,
    // The edge container is the only proxy in front of the API, and it sends one address.
    // Believing every hop (`true`) would take the leftmost value, which a visitor can write.
    trustProxy: trustEdgeOnly,
  });

  const limiter = createRateLimiter();

  /**
   * Files sent as a whole body (a `.integr8form` package, 1.3.0), as bytes.
   *
   * One parser per media type, and only the routes that declared `fileBody`
   * read the bytes; any other request of that type is handed on as a stream,
   * which is what the local media route's catch-all parser would have given
   * it. Fastify applies each route's own `bodyLimit` while reading.
   */
  const fileBodyRoutes = new Set(
    routes.filter((route) => route.fileBody !== undefined).map((route) => route.path),
  );
  for (const mediaType of new Set(
    routes.flatMap((route) => (route.fileBody === undefined ? [] : [route.fileBody])),
  )) {
    app.addContentTypeParser(mediaType, { parseAs: 'buffer' }, (request, body: Buffer, done) => {
      if (fileBodyRoutes.has(request.routeOptions.url ?? '')) {
        request.integr8.fileBody = new Uint8Array(body.buffer, body.byteOffset, body.length);
        done(null, {});
        return;
      }
      done(null, Readable.from([body]));
    });
  }

  // Before anything that could refuse a request: a preflight carries none of
  // the headers the later checks look for.
  const allowedOrigins = corsOrigins(config);
  registerCors(app, allowedOrigins, (origin) => {
    logger.warn('CORS refused a browser origin', { origin, allowedOrigins });
  });

  // ---------------------------------------------------------------------------
  // 1. Context, and the headers every response carries
  // ---------------------------------------------------------------------------

  app.addHook('onRequest', (request, reply, done) => {
    const requestId = String(request.id);

    reply.header('x-request-id', requestId);
    reply.header('min-supported-client', config.API_MIN_SUPPORTED_CLIENT);
    reply.header('x-api-release', config.API_RELEASE);

    request.integr8 = {
      requestId,
      logger: logger.child({
        requestId,
        method: request.method,
        path: request.url,
      }),
      config,
      services,
      principal: null,
      ipAddress: request.ip === '' ? null : request.ip,
      userAgent: header(request, 'user-agent'),
      acceptLanguage: header(request, 'accept-language'),
      idempotencyKey: header(request, 'idempotency-key'),
      bearerToken: bearer(header(request, 'authorization')),
      clientApp: readClientApp(header(request, 'x-client-app')),
      clientVersion: header(request, 'x-client-version') ?? undefined,
      startedAt: process.hrtime.bigint(),
      receivedAt: new Date(),
    };

    done();
  });

  // ---------------------------------------------------------------------------
  // 2. Is this client still supported?
  // ---------------------------------------------------------------------------

  app.addHook('onRequest', (request, _reply, done) => {
    // The health endpoints answer regardless: a load balancer sends no client
    // version, and a deployment that fails its own health check because of a
    // header policy is a bad afternoon.
    // Signed media links are followed by whatever fetched them — in production
    // they point at R2 and never reach this server — so they carry no client
    // headers and are authorised by their signature instead.
    if (
      request.url.startsWith('/health') ||
      request.url.startsWith('/openapi') ||
      request.url.startsWith(LOCAL_MEDIA_PREFIX)
    ) {
      done();
      return;
    }

    const verdict = assessClientVersion(
      header(request, 'x-client-version'),
      config.API_MIN_SUPPORTED_CLIENT,
    );

    if (verdict.supported) {
      done();
      return;
    }

    // 503 rather than 400: nothing is wrong with the request. The client is
    // simply older than this deployment serves, and `Retry-After` would be a
    // lie, so the message carries the actionable part.
    done(outdatedClientError(verdict, clientUpdateUrl(config)));
  });

  // ---------------------------------------------------------------------------
  // 3. Per-IP rate limit, before any database work
  // ---------------------------------------------------------------------------

  app.addHook('onRequest', async (request) => {
    if (request.url.startsWith('/health')) {
      return;
    }

    const ip = request.integr8.ipAddress;
    if (ip === null) {
      return;
    }

    await limiter.consume({
      bucketKey: `ip:${ip}`,
      limit: config.API_IP_RATE_LIMIT,
      windowMs: config.API_IP_RATE_WINDOW_SECONDS * 1000,
      logger: request.integr8.logger,
    });
  });

  // ---------------------------------------------------------------------------
  // Routes
  // ---------------------------------------------------------------------------

  for (const route of routes) {
    app.route({
      method: route.method.toUpperCase(),
      url: route.path,
      ...(route.bodyLimit === undefined ? {} : { bodyLimit: route.bodyLimit }),
      handler: async (request, reply) => {
        const context = request.integr8;

        // 4. Validation.
        const params = parse(route.params, request.params, 'params');
        const query = parse(route.query, request.query, 'query');
        const body = parse(route.body, request.body ?? {}, 'body');

        // 5. Authentication.
        if (route.security === 'platform') {
          // A super admin, with no company. Nothing below this line runs: there
          // is no role to check a permission against and no tenant to rate
          // limit, and the per-IP limit above already applies. The session is
          // re-read from the database on every request, so signing a dashboard
          // out takes effect at once rather than when its token lapses.
          context.platform = await authenticatePlatform(request, services);
          context.logger = context.logger.child({
            platformUserId: context.platform.platformUserId,
            platformSessionId: context.platform.sessionId,
          });
          // 5'. A session limited to test companies (the developer MCP server,
          // P38) reaches only the routes opened to it, for test companies only.
          await assertWithinSessionScope(route, params, context as PlatformRequestContext);
        }

        if (route.security === 'authenticated') {
          const principal = await authenticate(request, services);
          context.principal = principal;
          context.logger = context.logger.child(principalContext(principal));

          // An impersonation token is re-checked against its grant on every
          // request, so ending a session takes effect immediately rather than
          // whenever the access token happens to lapse.
          if (principal.impersonatedBy !== undefined) {
            const { limited } = await services.impersonation.assertStillPermitted(principal);
            // A seat from a session limited to test companies stays in the
            // company it acts in: no route that reaches beyond it.
            if (limited && route.crossTenant === true) {
              throw await limitedSeatRefusal(context, route, principal, 'cross_tenant');
            }
            // And only as far as the company is reachable (P46): a deleted
            // company not at all, and a published one (reopened or live) for
            // its setup routes only, a grant already in hand included.
            if (limited) {
              const reach = await setupReachOf(principal.tenantId);
              if (reach === 'none') {
                throw await limitedSeatRefusal(context, route, principal, 'published');
              }
              if (setupRoutesOnly(reach) && !openDuringReopen(route)) {
                throw await limitedSeatRefusal(
                  context,
                  route,
                  principal,
                  reach === 'reopened' ? 'reopened' : 'live',
                );
              }
            }
          }

          // 5a. Is the token's session still live? After the impersonation
          // check, so an ended impersonation keeps its own 403 rather than a
          // bare 401.
          context.session = await assertSessionLive(principal, services);

          // 5b. Is this company still being served? A suspension refuses reads
          // as well as writes; see http/suspension.ts for why.
          await assertTenantServable(principal.tenantId);

          // 5c. A company that has not paid keeps its reads and loses its
          // writes (P17). Method rather than permission: every permission that
          // writes would have to be classified, and a new one added without
          // being classified would default to allowed. A method cannot be
          // forgotten, and a route that genuinely needs to work read-only —
          // paying, signing out — says so on the route.
          if (route.allowedWhenReadOnly !== true && WRITES.has(request.method.toUpperCase())) {
            await assertTenantWritable(principal.tenantId);
          }

          // 6. Permission.
          if (
            route.anyPermission !== undefined &&
            !route.anyPermission.some((permission) => holds(principal, permission))
          ) {
            throw forbidden(
              `This action requires one of ${route.anyPermission.map((p) => `"${p}"`).join(', ')}.`,
            );
          }
          if (route.permission !== undefined) {
            try {
              assertHolds(principal, route.permission);
            } catch (error) {
              if (error instanceof PermissionDeniedError) {
                throw forbidden(
                  error.reason === 'staff_only'
                    ? `This is set up for your company by Integr8. Ask us, and we will make the change for you.`
                    : `This action requires the "${error.permission}" permission, which a ${error.role} does not hold.`,
                );
              }
              throw error;
            }
          }

          // 6b. The module, for routes that belong to one (the CRM). After the
          // permission, so a seat that may not use the CRM learns that first,
          // and before any work is done.
          if (route.feature !== undefined) {
            await assertFeatureEnabled(principal.tenantId, route.feature);
          }

          // 7. Per-tenant rate limit. One noisy company must not starve
          // another, and this runs after authentication because until then
          // there is no company to attribute the request to.
          await limiter.consume({
            bucketKey: `tenant:${principal.tenantId}`,
            limit: config.API_TENANT_RATE_LIMIT,
            windowMs: config.API_TENANT_RATE_WINDOW_SECONDS * 1000,
            logger: context.logger,
          });
        }

        // 8. Idempotency, then the handler.
        const run = async () => route.handler({ params, query, body }, context);
        if (
          route.idempotent === 'required' &&
          (context.idempotencyKey === null || context.idempotencyKey === '')
        ) {
          throw badRequest(
            'idempotency_key_required',
            'This request needs an Idempotency-Key header, so that a retry cannot repeat it.',
          );
        }
        const result =
          route.idempotent !== undefined && route.idempotent !== false && context.principal !== null
            ? await withIdempotency(
                context as RequestContext,
                {
                  method: request.method,
                  path: request.url,
                  // A file is compared by its digest: the same key with a
                  // different file is a different request, not a replay.
                  body:
                    route.fileBody === undefined
                      ? body
                      : {
                          sha256: createHash('sha256')
                            .update(context.fileBody ?? new Uint8Array())
                            .digest('hex'),
                        },
                },
                run,
              )
            : await run();

        for (const [name, value] of Object.entries(result.headers ?? {})) {
          reply.header(name, value);
        }

        return reply.status(result.status).send(result.body);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Failures
  // ---------------------------------------------------------------------------

  if (services.media instanceof LocalDiskStorage) {
    services.media.register(app, config.MEDIA_MAX_BYTES);
  }

  app.setNotFoundHandler((request, reply) => {
    const error = notFound(`No route matches ${request.method} ${request.url}`);
    return reply
      .status(error.status)
      .send(error.toResponse(request.integr8?.requestId ?? String(request.id)));
  });

  app.setErrorHandler((error, request, reply) => {
    const context: PublicRequestContext | undefined = request.integr8;
    const requestId = context?.requestId ?? String(request.id);
    const log = context?.logger ?? logger;

    const api = toApiError(error);

    for (const [name, value] of Object.entries(api.headers ?? {})) {
      reply.header(name, value);
    }

    if (isClientError(api)) {
      log.info('Request rejected', { status: api.status, code: api.code, reason: api.message });
    } else {
      log.error('Request failed', {
        status: api.status,
        code: api.code,
        reason: api.message,
        stack: error instanceof Error ? error.stack : undefined,
      });
      captureException(error, {
        requestId,
        ...(context === undefined ? {} : contextTags(context)),
      });
    }

    return reply.status(api.status).send(api.toResponse(requestId));
  });

  // ---------------------------------------------------------------------------
  // One line per request, carrying the same id the caller was given
  // ---------------------------------------------------------------------------

  app.addHook('onResponse', (request, reply, done) => {
    const context = request.integr8;
    if (context !== undefined) {
      context.logger.info('Request completed', {
        status: reply.statusCode,
        durationMs: Number(process.hrtime.bigint() - context.startedAt) / 1_000_000,
      });
    }
    done();
  });

  return app;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The token in an `Authorization: Bearer …` header, or null when there is none. */
function bearer(authorization: string | null): string | null {
  if (!authorization?.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = authorization.slice(7).trim();
  return token === '' ? null : token;
}

function header(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value === undefined || value === '' ? null : value;
}

function readClientApp(raw: string | null): ClientApp {
  return raw === 'web' || raw === 'desktop' || raw === 'mobile' ? raw : 'api';
}

function parse<T>(
  schema: { safeParse: (value: unknown) => { success: boolean; data?: T; error?: unknown } },
  value: unknown,
  where: 'body' | 'query' | 'params',
): T {
  const result = schema.safeParse(value);
  if (!result.success || result.data === undefined) {
    throw validationError(where, result.error as Parameters<typeof validationError>[1]);
  }
  return result.data;
}

/**
 * Reads the bearer token and verifies it.
 *
 * Every failure — missing header, wrong scheme, malformed token, expired token,
 * revoked session — produces the same 401 with the same message. Telling a
 * caller which one it was tells an attacker how close they are.
 */
async function authenticate(request: FastifyRequest, services: Services): Promise<Principal> {
  const authorization = header(request, 'authorization');
  if (!authorization?.toLowerCase().startsWith('bearer ')) {
    throw unauthorised();
  }

  try {
    return await services.tokens.verifyAccessToken(authorization.slice(7).trim());
  } catch (error) {
    if (error instanceof InvalidTokenError) {
      throw unauthorised();
    }
    throw error;
  }
}

/**
 * Refuses a token whose session has ended, with the same 401.
 *
 * A signature only proves the token was issued, not that its session is still
 * wanted: signing out everywhere, Change password, a suspension or staff
 * ending a session must stop the device well before the token lapses. The
 * answer is cached for thirty seconds per session (`SessionService.assertLive`).
 */
async function assertSessionLive(principal: Principal, services: Services): Promise<LiveSession> {
  try {
    return await services.sessions.assertLive(principal);
  } catch (error) {
    if (error instanceof SessionRevokedError) {
      throw unauthorised();
    }
    throw error;
  }
}

/**
 * The same, for a super admin's token (P15).
 *
 * Separate from {@link authenticate} rather than a branch inside it: these two
 * produce different types and must stay impossible to mix up, and the platform
 * one also checks that the session is still live on every request.
 */
async function authenticatePlatform(
  request: FastifyRequest,
  services: Services,
): Promise<PlatformPrincipal> {
  const authorization = header(request, 'authorization');
  if (!authorization?.toLowerCase().startsWith('bearer ')) {
    throw unauthorised();
  }

  try {
    return await services.platform.authenticate(authorization.slice(7).trim());
  } catch (error) {
    if (error instanceof InvalidTokenError || error instanceof SessionRevokedError) {
      throw unauthorised();
    }
    throw error;
  }
}

/**
 * The answer, and the platform audit line, when a seat acting under a grant
 * from a session limited to test companies calls a `crossTenant` route: the
 * same 403 `session_scope` the platform routes give that session.
 */
async function limitedSeatRefusal(
  context: PublicRequestContext,
  route: AnyRoute,
  principal: Principal,
  why: 'cross_tenant' | 'published' | 'reopened' | 'live',
): Promise<ApiError> {
  const staff = principal.impersonatedBy;
  if (staff !== undefined) {
    const platform = getPlatformDataSource();
    const account = await platform.platformUsers.findById(staff.pid);
    await platform.platformAudit.append({
      platformUserId: staff.pid,
      actorLabel: account?.email ?? staff.pid,
      action: 'platform.session_scope_refused',
      tenantId: principal.tenantId,
      targetKind: 'route',
      targetId: `${route.method.toUpperCase()} ${route.path}`,
      reason: null,
      metadata: { scope: 'test_companies', why, grantId: staff.gid },
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      requestId: context.requestId,
    });
  }
  return new ApiError(
    403,
    'session_scope',
    why === 'cross_tenant'
      ? 'This staff session is limited to test companies and may not use a route that reaches other companies.'
      : why === 'published'
        ? 'This company is out of reach of a staff session limited to test companies and companies in setup.'
        : why === 'live'
          ? 'This company is live: a staff session limited to test companies may use its setup routes only, never its people or business records.'
          : 'This company is reopened for setup only: a staff session limited to test companies and companies in setup may use its setup routes and nothing else.',
  );
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }

  if (error instanceof PermissionDeniedError) {
    return forbidden(error.message);
  }

  // Errors from @integr8/auth already carry a stable code and are safe to show.
  if (error instanceof AuthError) {
    return new ApiError(statusForAuthError(error.code), error.code, error.message);
  }

  // Fastify's own errors — an unparseable body, a body over the limit.
  const fastifyCode = (error as { code?: unknown }).code;
  if (
    fastifyCode === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
    fastifyCode === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
  ) {
    return new ApiError(400, 'invalid_body', 'The request body could not be read as JSON.');
  }
  if (fastifyCode === 'FST_ERR_CTP_BODY_TOO_LARGE') {
    return new ApiError(413, 'body_too_large', 'The request body is too large.');
  }
  if (typeof fastifyCode === 'string' && fastifyCode.startsWith('FST_ERR_CTP_')) {
    return new ApiError(400, 'invalid_body', 'The request body could not be read.');
  }

  // Anything else is ours, and its message was written for us rather than for a
  // stranger. It is logged in full and reported to Sentry; the caller gets the
  // request id and nothing more.
  return internal();
}

function statusForAuthError(code: string): number {
  switch (code) {
    case 'auth.rate_limited':
      return 429;
    case 'auth.account_locked':
      return 423;
    case 'auth.invalid_credentials':
    case 'auth.invalid_token':
    case 'auth.session_revoked':
    case 'auth.refresh_token_reuse':
      return 401;
    case 'auth.not_a_member':
    case 'auth.impersonation_denied':
    case 'auth.current_password_required':
      return 403;
    case 'auth.invitation_invalid':
    case 'auth.invitation_password_required':
    case 'auth.weak_password':
      return 422;
    case 'auth.identity_provider_unavailable':
      return 502;
    default:
      return 400;
  }
}

function contextTags(context: PublicRequestContext): Record<string, string> {
  return {
    ...(context.principal === null
      ? {}
      : { tenantId: context.principal.tenantId, userId: context.principal.userId }),
  };
}

declare module 'fastify' {
  interface FastifyRequest {
    integr8: PublicRequestContext & { startedAt: bigint };
  }
}
