import { NestFactory }           from '@nestjs/core';
import { ValidationPipe, Logger, VersioningType } from '@nestjs/common';
import { ConfigService }          from '@nestjs/config';
import helmet                     from 'helmet';
import { json, urlencoded }       from 'express';
import { Logger as PinoLogger }   from 'nestjs-pino';
import { AppModule }              from './app.module';
import { noStoreByDefault }       from './common/no-store-by-default.middleware';

// Money is stored as BigInt paise. JSON.stringify throws on BigInt by default;
// serialise to Number (paise « Number.MAX_SAFE_INTEGER, so lossless) for all
// API responses. This must be set before the app boots so that NestJS's
// built-in JSON serialiser picks it up.
(BigInt.prototype as unknown as { toJSON: () => number }).toJSON = function () {
  return Number(this);
};

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  // bodyParser:false → we install our own json/urlencoded parsers with a raised
  // limit. The Express default is 100 kB, which a large admin upload-confirm
  // (employee hierarchy / outlet master — hundreds of rows of JSON) exceeds,
  // surfacing as PayloadTooLargeError → "Internal server error". Cloud Run caps
  // the request at 32 MB, so 25 MB is a safe ceiling. Multipart file uploads are
  // unaffected (multer parses those independently).
  const app    = await NestFactory.create(AppModule, { bodyParser: false });

  // Structured logging (Chunk O1) — route all Nest logs through nestjs-pino so
  // framework + application logs share one JSON stream. flushLogs() drains any
  // buffered logs emitted during bootstrap before the app starts serving.
  app.useLogger(app.get(PinoLogger));
  app.flushLogs();

  // ── Never cache API responses in shared caches / across sessions ─────────
  // Default `private, no-store` on every response (handlers that set their own Cache-Control still win).
  // FIRST middleware, so even a body-parser error (400/413, which skips later middleware) carries it.
  // See no-store-by-default.middleware.ts — Cloudflare was edge-caching `.xlsx`/`.csv` downloads (2026-12-03).
  app.use(noStoreByDefault);

  // Capture the raw request bytes ONLY for the Hubble webhook, so its handler can
  // verify Hubble's `X-Verify` = Base64(HMAC-SHA256(rawBody, secret)) over the EXACT
  // bytes received (re-serialising the parsed JSON would change the bytes → signature
  // mismatch). Scoped by URL so no other route retains a buffer; parsing is unchanged.
  app.use(
    json({
      limit: '25mb',
      verify: (req, _res, buf) => {
        const url = (req as { url?: string }).url ?? '';
        if (url.startsWith('/v1/hubble/webhook')) {
          (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '25mb' }));

  // URI versioning — all feature controllers serve under /v1 (default version).
  // AppController (/, /health) is VERSION_NEUTRAL so liveness probes stay unversioned.
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  const config = app.get(ConfigService);

  // ── Security headers (Helmet) ────────────────────────────────────────────
  // Sets X-Frame-Options, X-Content-Type-Options, HSTS, etc.
  app.use(helmet());

  // ── CORS ────────────────────────────────────────────────────────────────
  // Allow the configured frontend origin(s). Set CORS_ORIGINS in .env.
  // Multiple origins can be comma-separated, e.g.:
  //   CORS_ORIGINS=https://platform.gifsy.com,https://admin.gifsy.com
  // Falls back to localhost:3000 for local development.
  const rawOrigins = config.get<string>('CORS_ORIGINS') ?? 'http://localhost:3000';
  const allowedOrigins = rawOrigins.split(',').map((o) => o.trim());
  app.enableCors({
    origin:      allowedOrigins,
    methods:     ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // ── Global validation pipe ───────────────────────────────────────────────
  // Enforces all class-validator decorators on DTOs.
  // whitelist:true strips unknown fields before they reach the handler.
  // forbidNonWhitelisted:true returns 400 instead of silently stripping.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist:              true,
      forbidNonWhitelisted:   true,
      transform:              true,
      transformOptions:       { enableImplicitConversion: true },
    }),
  );

  // GLB-2 boot check — POINTS_CONVERSION_RATE must be a finite positive number.
  // RewardsService uses this rate to convert points → paise for cash redemptions;
  // a zero or non-numeric rate silently produces zero-value PayoutTransactions
  // (GLB-2). Fail fast before the app accepts any traffic.
  // Default matches RewardsService: '1' when the env var is absent.
  const conversionRateRaw = process.env.POINTS_CONVERSION_RATE ?? '1';
  const conversionRate = parseFloat(conversionRateRaw);
  if (!isFinite(conversionRate) || conversionRate <= 0) {
    logger.error(
      `FATAL: POINTS_CONVERSION_RATE="${conversionRateRaw}" is not a finite positive number. ` +
        `Set a valid value (e.g. "1" for 1 point = ₹1) and restart the service.`,
    );
    process.exit(1);
  }

  const port = config.get<number>('PORT') ?? 4000;
  await app.listen(port);
  logger.log(`API listening on port ${port}`);
  logger.log(`CORS origins: ${allowedOrigins.join(', ')}`);
}

bootstrap();
