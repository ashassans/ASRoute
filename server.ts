import "dotenv/config";
import http from "node:http";
import path from "node:path";
import cors from "cors";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { toNodeHandler } from "better-auth/node";
import { databaseMode, ensureSchema, isNeonConfigured } from "./src/db/index.ts";
import { auth } from "./src/server/auth.ts";
import { analyticsRouter } from "./src/server/routes/analytics.ts";
import { combosRouter } from "./src/server/routes/combos.ts";
import { gatewayRouter } from "./src/server/routes/gateway.ts";
import { keysRouter } from "./src/server/routes/keys.ts";
import { playgroundRouter } from "./src/server/routes/playground.ts";
import { providersRouter } from "./src/server/routes/providers.ts";
import { searchRouter } from "./src/server/routes/search.ts";

const app = express();
const PORT = Number(process.env.PORT || 3000);
const authHandler = toNodeHandler(auth);

app.set("trust proxy", 1);

const isServerlessRuntime =
  process.env.VERCEL === "1" ||
  process.env.NETLIFY === "true" ||
  Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

const isTestRuntime =
  process.env.NODE_ENV === "test" ||
  process.execArgv.some((a) => a.includes("test")) ||
  process.argv.some((a) => a.includes("--test") || a.endsWith(".test.ts"));

function isTrustedControlPlaneOrigin(origin: string | undefined, req: Request): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const originHost = parsed.host.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();

    if (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]" ||
      hostname.endsWith(".run.app") ||
      hostname.endsWith(".netlify.app")
    ) {
      return true;
    }

    const reqHost = String(
      req.headers["x-forwarded-host"] || req.get("host") || ""
    )
      .split(",")[0]
      .trim()
      .toLowerCase();
    if (reqHost && originHost === reqHost) {
      return true;
    }

    for (const envUrl of [
      process.env.APP_URL,
      process.env.BETTER_AUTH_URL,
      process.env.URL,
      process.env.DEPLOY_PRIME_URL,
    ]) {
      if (!envUrl?.trim()) continue;
      try {
        if (new URL(envUrl.trim()).host.toLowerCase() === originHost) {
          return true;
        }
      } catch {
        // ignore invalid env URL
      }
    }
    return false;
  } catch {
    return false;
  }
}

const gatewayCors = cors({
  origin: true,
  credentials: false,
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Accept",
    "Authorization",
    "x-api-key",
    "X-API-Key",
    "X-Requested-With",
  ],
});

const ROOT_GATEWAY_PATHS = new Set([
  "/providers",
  "/models",
  "/voices",
  "/tts",
  "/text",
  "/audio/speech",
  "/audio/tts",
  "/audio/models",
  "/audio/providers",
  "/audio/voices",
]);

function normalizePathNoTrailing(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

app.use(["/v1", "/audio"], gatewayCors);
app.use(Array.from(ROOT_GATEWAY_PATHS), gatewayCors);

const apiCors = cors<Request>((req, callback) => {
  const origin = req.header("origin");
  callback(null, {
    origin: isTrustedControlPlaneOrigin(origin, req),
    credentials: true,
  });
});

app.use("/api", apiCors);

// Better Auth handler MUST precede express.json()
app.all("/api/auth/*", async (req: Request, res: Response) => {
  try {
    const isReadOnlySessionCheck =
      req.method === "GET" && req.path === "/api/auth/get-session";

    if (isReadOnlySessionCheck && (isNeonConfigured || !req.headers.cookie)) {
      try {
        return await authHandler(req, res);
      } catch (err) {
        if (res.headersSent) throw err;
        await ensureSchema();
        return await authHandler(req, res);
      }
    }

    await ensureSchema();
    return await authHandler(req, res);
  } catch (err) {
    console.error("[AS ROUTER] Auth handler error:", err);
    if (!res.headersSent) {
      return res.status(500).json({ error: "Authentication service error" });
    }
  }
});

app.use(express.json({ limit: "20mb" }));
app.use(
  (
    err: unknown,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (
      err instanceof SyntaxError &&
      "status" in err &&
      err.status === 400
    ) {
      return res.status(400).json({
        error: "Invalid JSON request body.",
        message: "Invalid JSON request body.",
      });
    }
    return next(err);
  }
);

// Unified AI Gateway Endpoints (/v1/* and root aliases for mobile SDKs)
app.use("/v1", gatewayRouter);
app.use((req: Request, res: Response, next: NextFunction) => {
  const norm = normalizePathNoTrailing(req.path);
  if (ROOT_GATEWAY_PATHS.has(norm) || norm.startsWith("/audio/")) {
    return gatewayRouter(req, res, next);
  }
  return next();
});

// Dashboard Control-Plane REST APIs (/api/*)
app.use("/api/keys", keysRouter);
app.use("/api/providers", providersRouter);
app.use("/api", combosRouter);
app.use("/api", analyticsRouter);
app.use("/api/playground", playgroundRouter);
app.use("/api/search", searchRouter);

// Ensure unmatched API / Gateway routes return clean JSON 404 instead of HTML
app.use("/v1", (_req: Request, res: Response) => {
  return res.status(404).json({ error: "route not found" });
});
app.use("/api", (_req: Request, res: Response) => {
  return res.status(404).json({ error: "route not found" });
});

async function startServer() {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== "production") {
    const hmrDisabled = process.env.DISABLE_HMR === "true";
    if (hmrDisabled) {
      app.get("/@vite/client", (_req: Request, res: Response) => {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
  }
  sheetsMap.delete(id);
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return pathname + "?" + queryToInject + (search ? "&" + search.slice(1) : "") + (hash || "");
}
export class ErrorOverlay {}
`);
      });
    }
    const viteModule = "vite";
    const { createServer: createViteServer } = await import(
      /* @vite-ignore */ viteModule
    );
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
        ws: hmrDisabled ? false : undefined,
        watch: null,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (req: Request, res: Response, next: NextFunction) => {
      const norm = normalizePathNoTrailing(req.path);
      if (
        norm.startsWith("/api/") ||
        norm.startsWith("/v1/") ||
        norm.startsWith("/audio/") ||
        ROOT_GATEWAY_PATHS.has(norm)
      ) {
        return next();
      }
      return res.sendFile(path.join(distDir, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `[AS ROUTER] Unified AI Gateway listening on http://0.0.0.0:${PORT} (DB mode: ${databaseMode})`
    );
    void ensureSchema().catch((err) => {
      console.error("[AS ROUTER] Background schema warmup failed:", err);
    });
  });

  const shutdown = async () => {
    httpServer.close();
    const g = globalThis as {
      _asRouterPglite?: { close?: () => Promise<void> };
      _asRouterPool?: { end?: () => Promise<void> };
    };
    try {
      await g._asRouterPglite?.close?.();
      await g._asRouterPool?.end?.();
    } catch {
      // ignore close errors during shutdown
    }
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

export default app;

if (!isServerlessRuntime && !isTestRuntime) {
  startServer().catch((err) => {
    console.error("[AS ROUTER] Fatal startup error:", err);
    process.exit(1);
  });
}
