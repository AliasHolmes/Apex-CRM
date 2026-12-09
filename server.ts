/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import dotenv from "dotenv";
if (!process.env.NODE_TEST_CONTEXT) {
  dotenv.config();
}
import http from "http";
import express from "express";
import compression from "compression";
import path from "path";
import { createServer as createViteServer } from "vite";
import apiRouter from "./server/routes/api.js";
import {
  getLeadsDb,
  closeLeadsDb,
  pruneExpiredEnrichmentCache,
  pruneExpiredKnowledgeGraph,
  purgeLlmCacheExpired,
  reconcileOrphanedMiningSessions,
  clearStaleSessionErrorMessages,
} from "./server/db.js";
import { closeBrightDataClient } from "./server/services/brightdata.js";
import { validateEngineConfig } from "./server/configValidation.js";
import {
  parseServerCliArgs,
  isHostedEnvironment,
  getConfiguredHostAllowlist,
  isAllowedHost,
  isAllowedOrigin,
  type HostValidationOptions,
  type OriginValidationOptions,
} from "./server/hostValidation.js";
import {
  isClientSocketAbortError,
  createSocketErrorGuard,
  handleHttpClientError,
} from "./server/socketGuard.js";

const app = express();

// Guard against unhandled client disconnect errors (e.g. ECONNRESET/EPIPE when closing browser tab)
app.use(createSocketErrorGuard());
const cliArgs = parseServerCliArgs(process.argv.slice(2));
const isHosted = isHostedEnvironment(process.env);
const PORT = cliArgs.port ?? (Number(process.env.PORT) || 3000);
const HOST = cliArgs.host ?? process.env.HOST ?? (isHosted ? "0.0.0.0" : "127.0.0.1");
const hostAllowlist = isHosted ? getConfiguredHostAllowlist(process.env) : [];

/**
 * True for wildcard bind addresses. The listener accepts non-loopback connections on these,
 * but isAllowedHost compares the request hostname against the literal wildcard value, so
 * without an allowlist every non-loopback request is rejected with 400.
 */
function isWildcardBindHost(host: string): boolean {
  const normalized = (host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "0.0.0.0" || normalized === "::" || normalized === "::0";
}
const isProduction =
  process.env.NODE_ENV === "production" ||
  process.argv.includes("--production");
const scriptSourcePolicy = isProduction ? "'self'" : "'self' 'unsafe-inline'";

// Request timing & performance monitoring (disabled by default; toggle with APEX_PERF_LOGS=true)
if (process.env.APEX_PERF_LOGS === "true") {
  const slowThreshold = Number(process.env.APEX_PERF_SLOW_THRESHOLD_MS) || 2000;
  app.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
      const duration = Date.now() - start;
      const isStreaming =
        req.originalUrl?.includes("/stream") ||
        req.originalUrl?.includes("/live") ||
        req.originalUrl?.includes("/find-leads") ||
        res.getHeader("content-type")?.toString().includes("text/event-stream");
      if (req.originalUrl?.startsWith("/api") && !isStreaming && duration > slowThreshold) {
        console.log(
          `[PERF] Slow API request: ${req.method} ${req.originalUrl} (${duration}ms)`,
        );
      }
    });
    next();
  });
}

// This is a single-user desktop service or hosted preview instance.
// Configure security headers, allowing iframe embedding when running in hosted environments.
app.disable("x-powered-by");
app.use((_, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (!isHosted) {
    res.setHeader("X-Frame-Options", "DENY");
  }
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  const frameAncestorsPolicy = isHosted ? "frame-ancestors *" : "frame-ancestors 'none'";
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; connect-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src ${scriptSourcePolicy}; base-uri 'self'; ${frameAncestorsPolicy}`,
  );
  next();
});
app.use(
  compression({
    filter: (req, res) => {
      if (req.headers["accept"]?.includes("text/event-stream")) {
        return false;
      }
      return compression.filter(req, res);
    },
  }),
);

// DNS-Rebinding Guard
// Validates Host and Origin headers on every API request BEFORE the 10 MB JSON body parser runs.
const hostValidationOptions: HostValidationOptions = {
  allowedHosts: hostAllowlist,
  allowCloudRun: isHosted,
  allowSameHost: true,
  serverHost: HOST,
};

const originValidationOptions: OriginValidationOptions = {
  allowedHosts: hostAllowlist,
  allowCloudRun: isHosted,
  allowSameHost: true,
};

app.use(
  ["/api", "/api/v1"],
  (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ): any => {
    if (
      !isAllowedHost(
        req.headers.host || "",
        PORT,
        req.socket?.localPort,
        hostValidationOptions,
      )
    ) {
      return res
        .status(400)
        .type("text/plain")
        .send(
          "Invalid Host header. Direct API access from unauthorized hosts is blocked.",
        );
    }

    if (
      !isAllowedOrigin(req.headers.origin, PORT, {
        ...originValidationOptions,
        requestHost: req.headers.host,
      })
    ) {
      return res
        .status(400)
        .type("text/plain")
        .send("Cross-origin API access is blocked.");
    }

    next();
  },
);

app.use(express.json({ limit: "10mb" }));

// Mount the API router. /api/v1 is a versioning seam aliasing /api so future
// breaking changes can land at /api/v2 without disturbing existing clients.
app.use("/api", apiRouter);
app.use("/api/v1", apiRouter);

// JSON 404 for unmatched API paths (must precede the SPA catch-all, otherwise
// unknown /api routes are served index.html with HTTP 200).
for (const scope of ["/api", "/api/v1"]) {
  app.use(scope, (_req, res) => {
    res.status(404).json({ apiVersion: 1, error: "Not found." });
  });
}
app.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (error instanceof SyntaxError && "body" in error) {
      return res
        .status(400)
        .json({ error: "Request body must be valid JSON." });
    }
    if (
      typeof error === "object" &&
      error &&
      "type" in error &&
      (error as { type?: string }).type === "entity.too.large"
    ) {
      return res
        .status(413)
        .json({ error: "Request body exceeds the 10 MB limit." });
    }
    return next(error);
  },
);

const apiErrorHandler = (
  error: any,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) => {
  if (res.headersSent) return next(error);
  const status = typeof error?.status === 'number' ? error.status : typeof error?.statusCode === 'number' ? error.statusCode : 500;
  // 4xx messages are client-facing validation text; 5xx must never leak internals
  // (SQL/provider messages, file paths) to the caller.
  const isServerError = status >= 500;
  const message = isServerError ? 'Internal server error' : (error?.message || 'Request failed');
  const code = isServerError ? 'INTERNAL_ERROR' : (error?.code || 'BAD_REQUEST');
  console.error("[API Unhandled Error]", req.method, req.originalUrl, error);
  res.status(status).json({
    apiVersion: 1,
    error: message,
    code,
  });
};

app.use('/api', apiErrorHandler);
app.use('/api/v1', apiErrorHandler);

// -----------------------------------------------------------------------------
// Dev & Build Routing Setup
// -----------------------------------------------------------------------------

async function startServer() {
  // Eagerly warm up the database during startup
  try {
    getLeadsDb();
    console.log("Database initialized and warmed up.");
    for (const warning of validateEngineConfig()) {
      console.warn(`[Config] ${warning}`);
    }
    const reconciled = reconcileOrphanedMiningSessions();
    if (reconciled > 0) {
      console.log(
        `[Startup] Reconciled ${reconciled} orphaned mining sessions to 'interrupted'.`,
      );
    }
    // One-time hygiene for rows written before the persist path cleared stale error
    // messages: terminal sessions must not keep an older run's failure text.
    const clearedErrors = clearStaleSessionErrorMessages();
    if (clearedErrors > 0) {
      console.log(
        `[Startup] Cleared stale error messages on ${clearedErrors} completed session(s).`,
      );
    }
  } catch (error) {
    console.error("Failed to eagerly initialize database:", error);
    process.exitCode = 1;
    return;
  }

  const server = http.createServer(app);

  // Safely close and destroy abruptly aborted client sockets (e.g. closing browser tab)
  server.on("clientError", (err: any, socket) => {
    handleHttpClientError(err, socket);
  });

  // Global guards to prevent client socket resets from terminating the Node process
  process.on("uncaughtException", (error: any) => {
    if (isClientSocketAbortError(error)) {
      return;
    }
    console.error("[Server] Fatal Uncaught Exception:", error);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason: any) => {
    if (isClientSocketAbortError(reason)) {
      return;
    }
    console.error("[Server] Unhandled Promise Rejection:", reason);
  });

  if (!isProduction) {
    // HMR must honor the same flag that disables file watching in vite.config.ts.
    // The inline createViteServer config wins over the config file, so passing an
    // unconditional `{ server }` here silently re-arms the Vite client's forced
    // full-page reload channel (vite:ws:disconnect -> location.reload()) even when
    // DISABLE_HMR=true. See docs/adr/0010-dev-server-hmr-reload-containment.md.
    const hmrDisabled = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: hmrDisabled ? false : { server },
        hmr: hmrDisabled ? false : { server },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);

    // Instrumentation: the Vite HMR socket shares this HTTP listener with the REST
    // and SSE endpoints, so it can drop under mining load. Vite's browser client
    // reacts to any drop with an unconditional location.reload(). Log upgrade and
    // close events so a drop is observable instead of surfacing as an unexplained
    // mid-session page reload.
    if (!hmrDisabled) {
      server.on("upgrade", (req, socket) => {
        const upgradePath = (req.url || "/").split("?")[0] || "/";
        console.log(`[Vite] HMR websocket upgrade: ${upgradePath}`);
        socket.on("close", () => {
          console.log(`[Vite] HMR websocket closed: ${upgradePath}`);
        });
      });
    }
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use((req, res, next) => {
      if (/\.(?:cjs|map)$/i.test(req.path)) return res.sendStatus(404);
      return next();
    });
    app.use(
      express.static(distPath, {
        index: false,
        maxAge: "1h",
        setHeaders: (res, filePath) => {
          if (path.basename(filePath) === "index.html") {
            res.setHeader("Cache-Control", "no-store");
          }
        },
      }),
    );
    // Express 5 uses path-to-regexp v8, where a catch-all must be named.
    app.get("/{*splat}", (req, res) => {
      if (path.extname(req.path)) return res.sendStatus(404);
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, HOST, () => {
    console.log(
      `Server launched at http://${HOST}:${PORT} in ${isProduction ? "production" : "development"} mode.`,
    );
    if (isWildcardBindHost(HOST) && hostAllowlist.length === 0) {
      console.warn(
        `[Host] WARNING: HOST=${HOST} is a wildcard bind and no host allowlist is configured ` +
          "(APP_URL, ALLOWED_HOSTS, ALLOWED_ORIGINS). The listener accepts non-loopback " +
          "connections, but the DNS-rebinding guard compares each request Host header against " +
          "the literal wildcard value, so every non-loopback request is rejected with HTTP 400 " +
          "until an allowlist or APP_URL is set.",
      );
    }
  });

  server.on("error", (error) => {
    console.error(`Unable to start Apex CRM on ${HOST}:${PORT}:`, error);
    process.exitCode = 1;
  });

  // Periodically prune expired enrichment cache and optimize SQLite indices (every 30 mins)
  const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000;
  const maintenanceTimer = setInterval(() => {
    try {
      const db = getLeadsDb();
      const pruned = pruneExpiredEnrichmentCache();
      if (pruned > 0)
        console.log(
          `[Maintenance] Pruned ${pruned} expired enrichment cache records.`,
        );
      const prunedGraph = pruneExpiredKnowledgeGraph();
      if (prunedGraph > 0)
        console.log(
          `[Maintenance] Pruned ${prunedGraph} expired knowledge-graph records (verdicts, company profiles, attribution).`,
        );
      const purgedLlm = purgeLlmCacheExpired();
      if (purgedLlm > 0)
        console.log(
          `[Maintenance] Purged ${purgedLlm} expired LLM cache records.`,
        );
      db.exec("PRAGMA optimize;");
    } catch (err) {
      console.warn("[Maintenance] Scheduled optimization failed:", err);
    }
  }, MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref();

  const shutdown = async (signal: string) => {
    clearInterval(maintenanceTimer);
    console.log(`
[${signal}] Shutting down Apex CRM server gracefully...`);
    setTimeout(() => {
      console.error("Server did not close in time - forcing exit.");
      process.exit(1);
    }, 5_000).unref();
    try {
      const reconciled = reconcileOrphanedMiningSessions(
        `Server process exited (${signal}).`,
      );
      if (reconciled > 0) {
        console.log(
          `[Shutdown:${signal}] Marked ${reconciled} active mining session(s) as 'interrupted'.`,
        );
      }
    } catch (dbErr) {
      console.warn("Could not update interrupted mining sessions:", dbErr);
    }
    try {
      await closeBrightDataClient({ reason: `Server shutdown (${signal})` });
    } catch (bdErr) {
      console.warn("Could not cleanly close Bright Data client:", bdErr);
    }
    try {
      closeLeadsDb();
    } catch (dbCloseErr) {
      console.warn("Could not cleanly close database:", dbCloseErr);
    }
    server.close(() => {
      console.log("HTTP server closed.");
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

startServer();
