import serverless from "serverless-http";
import app from "../../server.ts";

const handlerFn = serverless(app, {
  binary: ["image/*", "audio/*", "application/octet-stream"],
});

function resolveNetlifyPathname(event: {
  path?: string;
  rawPath?: string;
  rawUrl?: string;
  headers?: Record<string, string | undefined>;
  requestContext?: {
    http?: {
      path?: string;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}): string | undefined {
  const rawIncoming =
    (typeof event.rawPath === "string" && event.rawPath) ||
    (typeof event.path === "string" && event.path) ||
    (typeof event.requestContext?.http?.path === "string" &&
      event.requestContext.http.path) ||
    "";

  let rawUrlPath: string | undefined;
  if (typeof event.rawUrl === "string" && event.rawUrl.trim()) {
    try {
      rawUrlPath = new URL(event.rawUrl).pathname;
    } catch {
      // ignore invalid rawUrl
    }
  }

  let candidate = rawIncoming;
  if (candidate.startsWith("/.netlify/functions/api")) {
    candidate = candidate.slice("/.netlify/functions/api".length) || "/";
  }

  if ((!candidate || candidate === "/") && rawUrlPath && rawUrlPath !== "/") {
    candidate = rawUrlPath.startsWith("/.netlify/functions/api")
      ? rawUrlPath.slice("/.netlify/functions/api".length) || "/"
      : rawUrlPath;
  }

  return candidate || rawUrlPath || undefined;
}

export const handler = async (
  event: {
    path?: string;
    rawPath?: string;
    rawUrl?: string;
    headers?: Record<string, string | undefined>;
    requestContext?: {
      http?: {
        path?: string;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  },
  context: {
    callbackWaitsForEmptyEventLoop?: boolean;
    [key: string]: unknown;
  }
) => {
  if (context && typeof context === "object") {
    context.callbackWaitsForEmptyEventLoop = false;
  }

  let normalizedEvent = event;
  if (event && typeof event === "object") {
    const resolvedPath = resolveNetlifyPathname(event);
    if (resolvedPath) {
      normalizedEvent = {
        ...event,
        path: resolvedPath,
        ...(typeof event.rawPath === "string" ? { rawPath: resolvedPath } : {}),
        ...(event.requestContext?.http
          ? {
              requestContext: {
                ...event.requestContext,
                http: {
                  ...event.requestContext.http,
                  path: resolvedPath,
                },
              },
            }
          : {}),
      };
    }
  }

  return handlerFn(normalizedEvent, context);
};
