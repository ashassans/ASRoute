import assert from "node:assert/strict";
import http from "node:http";
import { eq } from "drizzle-orm";
import express from "express";
import test, { after } from "node:test";
import { db, ensureSchema } from "../../db/index.ts";
import {
  combos,
  comboTiers,
  gatewayApiKeys,
  providerConnections,
  user,
} from "../../db/schema.ts";
import {
  AUDIO_PROVIDER_PRESETS,
  getConnectionPrefix,
  getProviderSpec,
  hasFreeModelSuffix,
  isAudioProvider,
  isModelKnownFree,
  isNonLlmProvider,
  isSearchProvider,
  LLM_PROVIDER_PRESETS,
  READY_MADE_PROVIDER_PRESETS,
  SEARCH_PROVIDER_PRESETS,
} from "../../shared/catalog.ts";
import {
  decryptSecret,
  encryptSecret,
  generateGatewayApiKey,
  hashGatewayApiKey,
} from "../crypto.ts";
import {
  fetchProviderModels,
  invokeUpstreamCompletion,
  UpstreamHttpError,
} from "../providers.ts";
import {
  classifyRequestIntent,
  clearGatewayResponseCache,
  evaluateTierEligibility,
  executeGatewayChatCompletion,
  globToRegex,
  orderTiersByStrategy,
  resolveRoutingTarget,
} from "../routerEngine.ts";
import {
  gatewayRouter,
  isModelAllowedForKey,
  normalizeResponsesBodyToChatRequest,
} from "../routes/gateway.ts";
import {
  buildReadyMadeComboTiers,
  validateLlmComboConnections,
} from "../routes/combos.ts";
import {
  removeConnectionModels,
  testConnectionModelsBatch,
} from "../routes/providers.ts";
import {
  extractReadableContentFromHtml,
  parseDuckDuckGoHtml,
} from "../searchEngine.ts";
import { isBlockedHost, validateOutboundUrl } from "../urlSafety.ts";
import { resolveGeminiTtsVoice, wrapPcm16LeAsWav } from "../ttsEngine.ts";
import { serializeEncryptedKeyPool } from "../utils/connections.ts";

after(async () => {
  const g = globalThis as {
    _asRouterPglite?: { close?: () => Promise<void> };
  };
  await g._asRouterPglite?.close?.();
});

function makeConn(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: "conn_1",
    userId: "user_1",
    provider: "openai",
    name: "OpenAI Main",
    baseUrl: null,
    defaultModel: "gpt-4.1-mini",
    availableModels: null,
    modelHealth: null,
    encryptedApiKey: null,
    encryptedKeyPool: null,
    keyPoolCursor: 0,
    useServerKey: false,
    isActive: true,
    rpmLimit: null,
    rpdLimit: null,
    dailyTokenQuota: null,
    monthlyUsdQuota: null,
    usedRequestsToday: 0,
    usedTokensToday: 0,
    usedCostMonth: 0,
    quotaResetAt: now,
    circuitStatus: "healthy",
    failureCount: 0,
    cooldownUntil: null,
    lastLatencyMs: 250,
    lastError: null,
    createdAt: now,
    ...overrides,
  } as any;
}

function makeTier(overrides: Record<string, unknown> = {}) {
  return {
    id: "tier_1",
    comboId: "combo_1",
    connectionId: "conn_1",
    upstreamModel: "gpt-4.1-mini",
    priority: 0,
    weight: 100,
    maxRetries: 1,
    requestCount: 0,
    ...overrides,
  } as any;
}

test("urlSafety blocks private, loopback, metadata, and invalid protocols", () => {
  assert.equal(isBlockedHost("localhost"), true);
  assert.equal(isBlockedHost("127.0.0.1"), true);
  assert.equal(isBlockedHost("169.254.169.254"), true);
  assert.equal(isBlockedHost("metadata.google.internal"), true);
  assert.equal(isBlockedHost("10.0.0.5"), true);
  assert.equal(isBlockedHost("192.168.1.10"), true);
  assert.equal(isBlockedHost("172.16.0.1"), true);
  assert.equal(isBlockedHost("service.local"), true);
  assert.equal(isBlockedHost("::1"), true);
  assert.equal(isBlockedHost("api.openai.com"), false);

  assert.throws(() => validateOutboundUrl("file:///etc/passwd"));
  assert.throws(() => validateOutboundUrl("http://user:pass@api.openai.com/v1"));
  assert.throws(() => validateOutboundUrl("http://169.254.169.254/latest/meta-data"));
  assert.throws(() => validateOutboundUrl("http://localhost:3000/v1"));

  const valid = validateOutboundUrl("https://api.openai.com/v1");
  assert.equal(valid.hostname, "api.openai.com");
});

test("crypto encrypt/decrypt roundtrip and gateway API key hashing", () => {
  const plaintext = "sk-test-secret-value-12345";
  const encrypted = encryptSecret(plaintext);
  assert.notEqual(encrypted, plaintext);
  assert.equal(decryptSecret(encrypted), plaintext);

  const tampered = encrypted.slice(0, -4) + "abcd";
  assert.throws(() => decryptSecret(tampered));

  const generated = generateGatewayApiKey();
  assert.ok(generated.rawKey.startsWith("sk-asr-"));
  assert.equal(hashGatewayApiKey(generated.rawKey), generated.keyHash);
});

test("catalog isModelKnownFree and Nov 2026 primary models are configured", () => {
  assert.equal(isModelKnownFree("openrouter", "openrouter/free"), true);
  assert.equal(
    isModelKnownFree("openrouter", "meta-llama/llama-4-scout:free"),
    true
  );
  assert.equal(isModelKnownFree("gemini", "gemini-2.5-flash"), true);
  assert.equal(isModelKnownFree("gemini", "gemini-4-hydrogen"), true);
  assert.equal(isModelKnownFree("gemini", "gemini-2.5-pro"), false);
  assert.equal(isModelKnownFree("openai", "gpt-6.2-sol"), false);
  assert.equal(isModelKnownFree("anthropic", "claude-sonnet-5-5"), false);

  assert.equal(getProviderSpec("gemini").models[0]?.id, "gemini-4-hydrogen");
  assert.equal(getProviderSpec("openai").models[0]?.id, "gpt-6.2-sol");
  assert.equal(getProviderSpec("anthropic").models[0]?.id, "claude-sonnet-5-5");
  assert.equal(getProviderSpec("deepseek").models[0]?.id, "deepseek-flash");
  assert.equal(
    getProviderSpec("deepseek").models.some((m) => m.id === "deepseek-v4-pro"),
    true
  );
});

test("routerEngine globToRegex and classifyRequestIntent", () => {
  const regex = globToRegex("gpt-*");
  assert.equal(regex.test("gpt-4.1-mini"), true);
  assert.equal(regex.test("claude-sonnet-4"), false);

  assert.equal(
    classifyRequestIntent({
      messages: [{ role: "user", content: "```ts\nconst a = 1;\n```" }],
    }),
    "coding"
  );
  assert.equal(
    classifyRequestIntent({
      messages: [{ role: "user", content: "Hi there" }],
    }),
    "fast"
  );
  assert.equal(
    classifyRequestIntent({
      messages: [{ role: "user", content: "Check weather" }],
      tools: [
        {
          type: "function",
          function: { name: "get_weather", parameters: {} },
        },
      ],
    }),
    "tools"
  );
  assert.equal(
    classifyRequestIntent({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this?" },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
      ],
    }),
    "vision"
  );
});

test("evaluateTierEligibility handles quotas, UTC rollover, and circuit cooldowns", () => {
  const now = new Date("2026-11-21T12:00:00Z");

  assert.deepEqual(evaluateTierEligibility(makeConn(), now), {
    eligible: true,
  });
  assert.equal(
    evaluateTierEligibility(makeConn({ isActive: false }), now).eligible,
    false
  );

  // Exhausted today's quota blocks requests
  assert.equal(
    evaluateTierEligibility(
      makeConn({ rpdLimit: 10, usedRequestsToday: 10, quotaResetAt: now }),
      now
    ).reason,
    "daily_request_quota_exceeded"
  );

  // Quota from yesterday automatically resets at UTC midnight
  const yesterday = new Date("2026-11-20T23:00:00Z");
  assert.equal(
    evaluateTierEligibility(
      makeConn({
        rpdLimit: 10,
        usedRequestsToday: 10,
        quotaResetAt: yesterday,
      }),
      now
    ).eligible,
    true
  );

  // Open circuit during cooldown is rejected; expired cooldown promotes to half_open
  assert.equal(
    evaluateTierEligibility(
      makeConn({
        circuitStatus: "open",
        cooldownUntil: new Date(now.getTime() + 60_000),
      }),
      now
    ).reason,
    "circuit_open_cooldown"
  );
  assert.deepEqual(
    evaluateTierEligibility(
      makeConn({
        circuitStatus: "open",
        cooldownUntil: new Date(now.getTime() - 1000),
      }),
      now
    ),
    { eligible: true, promotedToHalfOpen: true }
  );
});

test("orderTiersByStrategy orders priority, round_robin, cost_optimized, and intent_auto", () => {
  const paidConn = makeConn({ id: "c_paid", provider: "openai" });
  const freeConn = makeConn({ id: "c_free", provider: "gemini" });

  const tiers = [
    {
      tier: makeTier({ id: "t_paid", connectionId: "c_paid", upstreamModel: "gpt-4.1", priority: 0 }),
      connection: paidConn,
    },
    {
      tier: makeTier({ id: "t_free", connectionId: "c_free", upstreamModel: "gemini-2.5-flash", priority: 1 }),
      connection: freeConn,
    },
  ];

  assert.deepEqual(
    orderTiersByStrategy(tiers, "priority", 0, "fast").map((x) => x.tier.id),
    ["t_paid", "t_free"]
  );
  assert.deepEqual(
    orderTiersByStrategy(tiers, "round_robin", 1, "fast").map((x) => x.tier.id),
    ["t_free", "t_paid"]
  );
  assert.deepEqual(
    orderTiersByStrategy(tiers, "cost_optimized", 0, "fast").map((x) => x.tier.id),
    ["t_free", "t_paid"]
  );
  assert.deepEqual(
    orderTiersByStrategy(tiers, "intent_auto", 0, "fast").map((x) => x.tier.id),
    ["t_free", "t_paid"]
  );
  assert.deepEqual(
    orderTiersByStrategy(tiers, "intent_auto", 0, "coding").map((x) => x.tier.id),
    ["t_paid", "t_free"]
  );
});

test("resolveRoutingTarget prioritizes active connection owning nested-slash model ID", async () => {
  await ensureSchema();
  const uid = "user_route_nested";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Route Test",
    email: "route-test@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_openai_non_owner",
      userId: uid,
      provider: "openai",
      name: "OpenAI",
      availableModels: JSON.stringify(["gpt-4.1-mini"]),
      encryptedApiKey: encryptSecret("sk-test-openai"),
      isActive: true,
      lastLatencyMs: 90,
    },
    {
      id: "conn_openrouter_owner",
      userId: uid,
      provider: "openrouter",
      name: "OpenRouter",
      availableModels: JSON.stringify(["meta-llama/llama-3.3-70b-instruct:free"]),
      encryptedApiKey: encryptSecret("sk-test-or"),
      isActive: true,
      lastLatencyMs: 320,
    },
  ]);

  const target = await resolveRoutingTarget(
    uid,
    "meta-llama/llama-3.3-70b-instruct:free"
  );
  assert.equal(target.matchedVia, "default");
  assert.equal(target.tiers[0]?.connection.id, "conn_openrouter_owner");
  assert.equal(
    target.tiers[0]?.tier.upstreamModel,
    "meta-llama/llama-3.3-70b-instruct:free"
  );
});

test("executeGatewayChatCompletion falls back across HTTP 429, inline SSE 200 error, and isolates single 429 circuit", async () => {
  await ensureSchema();
  const uid = "user_fb_test";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Fallback Test",
    email: "fallback-test@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_fb_1",
      userId: uid,
      provider: "openai",
      name: "Tier 1 OpenAI",
      baseUrl: "https://api.openai.com/v1",
      encryptedApiKey: encryptSecret("sk-key-1"),
      isActive: true,
    },
    {
      id: "conn_fb_2",
      userId: uid,
      provider: "openrouter",
      name: "Tier 2 OpenRouter",
      baseUrl: "https://openrouter.ai/api/v1",
      encryptedApiKey: encryptSecret("sk-key-2"),
      isActive: true,
    },
    {
      id: "conn_fb_3",
      userId: uid,
      provider: "groq",
      name: "Tier 3 Groq",
      baseUrl: "https://api.groq.com/openai/v1",
      encryptedApiKey: encryptSecret("sk-key-3"),
      isActive: true,
    },
  ]);

  await db.insert(combos).values({
    id: "combo_fb_1",
    userId: uid,
    name: "resilient-combo",
    strategy: "priority",
    isActive: true,
  });

  await db.insert(comboTiers).values([
    {
      id: "tier_fb_1",
      comboId: "combo_fb_1",
      connectionId: "conn_fb_1",
      upstreamModel: "gpt-4.1-mini",
      priority: 0,
      weight: 100,
    },
    {
      id: "tier_fb_2",
      comboId: "combo_fb_1",
      connectionId: "conn_fb_2",
      upstreamModel: "meta-llama/llama-3.3-70b-instruct:free",
      priority: 1,
      weight: 100,
    },
    {
      id: "tier_fb_3",
      comboId: "combo_fb_1",
      connectionId: "conn_fb_3",
      upstreamModel: "llama-3.3-70b-versatile",
      priority: 2,
      weight: 100,
    },
  ]);

  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const seenUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);

    if (url.includes("api.openai.com")) {
      return new Response(
        JSON.stringify({ error: { message: "Rate limit exceeded" } }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.includes("openrouter.ai")) {
      const sseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"error":{"code":503,"message":"Provider overloaded"}}\n\n'
            )
          );
          controller.close();
        },
      });
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    const okSseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"Recovered ok"}}]}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":3}}\n\n'
          )
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(okSseBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    const deltas: string[] = [];
    const res1 = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "resilient-combo",
        messages: [{ role: "user", content: "Hello" }],
        stream: true,
      },
      onStreamDelta: (d) => {
        if (d.content) deltas.push(d.content);
      },
    });

    assert.equal(res1.resolvedProvider, "groq");
    assert.equal(res1.resolvedModel, "llama-3.3-70b-versatile");
    assert.equal(res1.content, "Recovered ok");
    assert.equal(deltas.join(""), "Recovered ok");
    assert.equal(res1.fallbackAttempts.length, 3);
    assert.equal(res1.fallbackAttempts[0]?.status, "failed");
    assert.equal(res1.fallbackAttempts[0]?.statusCode, 429);
    assert.equal(res1.fallbackAttempts[1]?.status, "failed");
    assert.equal(res1.fallbackAttempts[1]?.statusCode, 503);
    assert.equal(res1.fallbackAttempts[2]?.status, "success");

    // Single 429 failure should NOT open the whole connection circuit yet (requires >= 2)
    const [conn1AfterFirst] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, "conn_fb_1"));
    assert.equal(conn1AfterFirst?.circuitStatus, "healthy");
    assert.equal(conn1AfterFirst?.failureCount, 1);

    // Second request hitting another 429 on Tier 1 SHOULD open its circuit
    const res2 = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "resilient-combo",
        messages: [{ role: "user", content: "Hello again" }],
        stream: true,
      },
      onStreamDelta: () => {},
    });
    assert.equal(res2.resolvedProvider, "groq");
    const [conn1AfterSecond] = await db
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, "conn_fb_1"));
    assert.equal(conn1AfterSecond?.circuitStatus, "open");
    assert.equal(conn1AfterSecond?.failureCount, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invokeUpstreamCompletion retries without stream_options on 400 and rejects empty completions", async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const capturedBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
    capturedBodies.push(parsed);

    if (capturedBodies.length === 1) {
      return new Response("Extra inputs are not permitted: stream_options", {
        status: 400,
      });
    }
    if (capturedBodies.length === 2) {
      const sseBody = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"Streamed"}}]}\n\n')
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    return new Response(
      JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const ok = await invokeUpstreamCompletion({
      provider: "openai",
      model: "gpt-4.1-mini",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      request: {
        model: "gpt-4.1-mini",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      },
      onStreamDelta: () => {},
    });
    assert.equal(ok.content, "Streamed");
    assert.equal(capturedBodies.length, 2);
    assert.ok("stream_options" in capturedBodies[0]!);
    assert.equal("stream_options" in capturedBodies[1]!, false);

    await assert.rejects(
      () =>
        invokeUpstreamCompletion({
          provider: "openai",
          model: "gpt-4.1-mini",
          apiKey: "sk-test",
          baseUrl: "https://api.openai.com/v1",
          request: {
            model: "gpt-4.1-mini",
            messages: [{ role: "user", content: "hi" }],
            stream: false,
          },
        }),
      (err: unknown) =>
        err instanceof UpstreamHttpError &&
        err.statusCode === 502 &&
        err.retryable === true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invokeUpstreamCompletion aborts stalled SSE stream cleanly on timeoutMs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const stalledStream = new ReadableStream({
      start() {
        // Never enqueue or close to simulate an upstream hang after headers
      },
    });
    return new Response(stalledStream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        invokeUpstreamCompletion({
          provider: "openai",
          model: "gpt-4.1-mini",
          apiKey: "sk-test",
          baseUrl: "https://api.openai.com/v1",
          timeoutMs: 80,
          request: {
            model: "gpt-4.1-mini",
            messages: [{ role: "user", content: "hi" }],
            stream: true,
          },
          onStreamDelta: () => {},
        }),
      (err: unknown) =>
        err instanceof UpstreamHttpError &&
        err.statusCode === 504 &&
        err.retryable === true
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("routerEngine rotates pooled keys, retries tier 5xx, caches streaming responses, and enforces semantic API key scope", async () => {
  await ensureSchema();
  const uid = "user_pool_retry_test";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Pool Retry Test",
    email: "pool-retry@example.com",
  });

  await db.insert(providerConnections).values({
    id: "conn_pool_1",
    userId: uid,
    provider: "openai",
    name: "Pooled OpenAI",
    baseUrl: "https://api.openai.com/v1",
    encryptedApiKey: encryptSecret("sk-pool-primary"),
    encryptedKeyPool: serializeEncryptedKeyPool(["sk-pool-secondary"]),
    keyPoolCursor: 0,
    isActive: true,
  });

  await db.insert(combos).values({
    id: "combo_pool_1",
    userId: uid,
    name: "smart-pool",
    strategy: "priority",
    enableCache: true,
    isActive: true,
  });

  await db.insert(comboTiers).values({
    id: "tier_pool_1",
    comboId: "combo_pool_1",
    connectionId: "conn_pool_1",
    upstreamModel: "gpt-6.2-sol",
    priority: 0,
    weight: 100,
    maxRetries: 2,
  });

  assert.equal(
    await isModelAllowedForKey("smart-pool", uid, "combo/smart-pool"),
    true
  );
  assert.equal(
    await isModelAllowedForKey("smart-pool", uid, "as-router-combo/smart-pool"),
    true
  );
  assert.equal(
    await isModelAllowedForKey("smart-pool", uid, "combo_pool_1"),
    true
  );
  assert.equal(
    await isModelAllowedForKey("smart-pool", uid, "other-combo"),
    false
  );

  // Verify Mistral, xAI & Perplexity auto-inference from unprefixed model IDs
  await db.insert(providerConnections).values([
    {
      id: "conn_mistral_auto",
      userId: uid,
      provider: "mistral",
      name: "Mistral Auto",
      encryptedApiKey: encryptSecret("sk-mistral-auto"),
      isActive: true,
    },
    {
      id: "conn_xai_auto",
      userId: uid,
      provider: "xai",
      name: "xAI Auto",
      encryptedApiKey: encryptSecret("sk-xai-auto"),
      isActive: true,
    },
    {
      id: "conn_pplx_auto",
      userId: uid,
      provider: "perplexity",
      name: "Perplexity Auto",
      encryptedApiKey: encryptSecret("sk-pplx-auto"),
      isActive: true,
    },
  ]);
  const mistralTarget = await resolveRoutingTarget(uid, "mistral-large-latest");
  assert.equal(mistralTarget.tiers[0]?.connection.provider, "mistral");
  const xaiTarget = await resolveRoutingTarget(uid, "grok-4.7");
  assert.equal(xaiTarget.tiers[0]?.connection.provider, "xai");
  const pplxTarget = await resolveRoutingTarget(uid, "sonar");
  assert.equal(pplxTarget.tiers[0]?.connection.provider, "perplexity");
  assert.equal(getProviderSpec("cerebras").defaultBaseUrl, "https://api.cerebras.ai/v1");
  assert.equal(getProviderSpec("together").defaultBaseUrl, "https://api.together.xyz/v1");
  assert.equal(getProviderSpec("fireworks").defaultBaseUrl, "https://api.fireworks.ai/inference/v1");

  clearGatewayResponseCache(uid);
  const originalFetch = globalThis.fetch;
  const authHeaders: string[] = [];
  let callCount = 0;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    callCount += 1;
    const headers = init?.headers as Record<string, string> | undefined;
    authHeaders.push(headers?.Authorization || headers?.authorization || "");

    // Call 1 (key 1): 429 -> rotate to key 2
    // Call 2 (key 2): 503 -> triggers retry pass #2 (maxRetries=2)
    // Call 3 (key 1): 200 OK
    if (callCount === 1) {
      return new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
        status: 429,
      });
    }
    if (callCount === 2) {
      return new Response(JSON.stringify({ error: { message: "Transient 503" } }), {
        status: 503,
      });
    }

    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "Cached stream replay!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const first = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "smart-pool",
        messages: [{ role: "user", content: "Cache me please" }],
        stream: false,
        temperature: 0.2,
      },
    });
    assert.equal(first.content, "Cached stream replay!");
    assert.equal(callCount, 3);
    assert.equal(authHeaders[0], "Bearer sk-pool-primary");
    assert.equal(authHeaders[1], "Bearer sk-pool-secondary");

    // Second identical call WITH stream=true should hit cache and replay chunks without upstream fetch
    const streamDeltas: string[] = [];
    const second = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "smart-pool",
        messages: [{ role: "user", content: "Cache me please" }],
        stream: true,
        temperature: 0.2,
      },
      onStreamDelta: (d) => {
        if (d.content) streamDeltas.push(d.content);
      },
    });
    assert.equal(second.cached, true);
    assert.equal(second.content, "Cached stream replay!");
    assert.equal(streamDeltas.join(""), "Cached stream replay!");
    assert.equal(callCount, 3);
  } finally {
    globalThis.fetch = originalFetch;
    clearGatewayResponseCache(uid);
  }
});

test("urlSafety ALLOW_LOCAL_PROVIDERS permits localhost Ollama while still blocking cloud metadata", () => {
  const prev = process.env.ALLOW_LOCAL_PROVIDERS;
  process.env.ALLOW_LOCAL_PROVIDERS = "true";
  try {
    assert.equal(isBlockedHost("localhost"), false);
    assert.equal(isBlockedHost("127.0.0.1"), false);
    assert.equal(isBlockedHost("169.254.169.254"), true);
    assert.equal(isBlockedHost("metadata.google.internal"), true);
    assert.equal(validateOutboundUrl("http://localhost:11434/v1").port, "11434");
    assert.throws(() => validateOutboundUrl("http://169.254.169.254/latest"));
  } finally {
    if (prev === undefined) {
      delete process.env.ALLOW_LOCAL_PROVIDERS;
    } else {
      process.env.ALLOW_LOCAL_PROVIDERS = prev;
    }
  }
});
test("getConnectionPrefix and resolveRoutingTarget resolve custom preset prefixes cleanly", async () => {
  assert.equal(
    getConnectionPrefix({
      provider: "custom",
      name: "SambaNova",
      baseUrl: "https://api.sambanova.ai/v1",
    }),
    "sambanova"
  );
  assert.equal(
    getConnectionPrefix({
      provider: "custom",
      name: "Cloudflare Workers AI #2",
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/acc_12345/ai/v1",
    }),
    "cloudflare"
  );
  assert.equal(
    getConnectionPrefix({
      provider: "custom",
      name: "My Private Gateway",
      baseUrl: "https://gateway.example.com/v1",
    }),
    "my-private-gateway"
  );
  assert.ok(READY_MADE_PROVIDER_PRESETS.every((p) => Boolean(p.category)));
  const presetKeys = READY_MADE_PROVIDER_PRESETS.map((p) => p.key);
  assert.equal(new Set(presetKeys).size, presetKeys.length);
  assert.equal(
    getConnectionPrefix({
      provider: "custom",
      name: "Dahl Inference",
      baseUrl: "https://inference.dahl.global/v1",
    }),
    "dahl"
  );
  const freeTierPresets = READY_MADE_PROVIDER_PRESETS.filter(
    (p) => p.freeTier === "free-tier"
  );
  const freeCreditsPresets = READY_MADE_PROVIDER_PRESETS.filter(
    (p) => p.freeTier === "free-credits"
  );
  assert.ok(freeTierPresets.length >= 10);
  assert.ok(freeCreditsPresets.length >= 10);
  assert.ok(
    READY_MADE_PROVIDER_PRESETS.every(
      (p) => !p.freeTier || Boolean(p.freeTierNote?.trim())
    )
  );

  await ensureSchema();
  const uid = "user_prefix_test";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Prefix Test",
    email: "prefix-test@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_pref_sambanova",
      userId: uid,
      provider: "custom",
      name: "SambaNova",
      baseUrl: "https://api.sambanova.ai/v1",
      defaultModel: "Meta-Llama-3.3-70B-Instruct",
      encryptedApiKey: encryptSecret("sk-test-sn"),
      isActive: true,
    },
    {
      id: "conn_pref_cohere",
      userId: uid,
      provider: "custom",
      name: "Cohere",
      baseUrl: "https://api.cohere.ai/compatibility/v1",
      defaultModel: "command-a-03-2025",
      encryptedApiKey: encryptSecret("sk-test-cohere"),
      isActive: true,
    },
  ]);

  const snTarget = await resolveRoutingTarget(
    uid,
    "sambanova/Meta-Llama-3.3-70B-Instruct"
  );
  assert.equal(snTarget.matchedVia, "direct");
  assert.equal(snTarget.tiers[0]?.connection.id, "conn_pref_sambanova");
  assert.equal(
    snTarget.tiers[0]?.tier.upstreamModel,
    "Meta-Llama-3.3-70B-Instruct"
  );

  const coTarget = await resolveRoutingTarget(uid, "cohere/command-a-03-2025");
  assert.equal(coTarget.matchedVia, "direct");
  assert.equal(coTarget.tiers[0]?.connection.id, "conn_pref_cohere");
  assert.equal(coTarget.tiers[0]?.tier.upstreamModel, "command-a-03-2025");
});

test("buildReadyMadeComboTiers ranks providers by preset intent and free eligibility", () => {
  const conns = [
    makeConn({
      id: "c_groq",
      provider: "groq",
      name: "Groq",
      defaultModel: "llama-3.3-70b-versatile",
      availableModels: JSON.stringify(["llama-3.3-70b-versatile"]),
      lastLatencyMs: 180,
    }),
    makeConn({
      id: "c_openai",
      provider: "openai",
      name: "OpenAI",
      defaultModel: "gpt-4.1-mini",
      availableModels: JSON.stringify(["gpt-4.1-mini", "o4-mini", "gpt-6.2-sol"]),
      lastLatencyMs: 420,
    }),
    makeConn({
      id: "c_deepseek",
      provider: "deepseek",
      name: "DeepSeek",
      defaultModel: "deepseek-chat",
      availableModels: JSON.stringify(["deepseek-chat", "deepseek-r1"]),
      lastLatencyMs: 550,
    }),
  ];

  const smartTiers = buildReadyMadeComboTiers("smart-auto", conns);
  assert.ok(smartTiers.length >= 3);

  const freeTiers = buildReadyMadeComboTiers("free-pool", conns);
  assert.ok(freeTiers.every((t) => t.connectionId !== "c_openai"));

  const fastTiers = buildReadyMadeComboTiers("fast-chat", conns);
  assert.equal(fastTiers[0]?.connectionId, "c_groq");

  const reasoningTiers = buildReadyMadeComboTiers("deep-reasoning", conns);
  assert.ok(
    reasoningTiers.some(
      (t) =>
        t.upstreamModel.includes("r1") || t.upstreamModel.includes("o4")
    )
  );
});

test("search catalog helpers distinguish search engines from LLM providers and presets include Tavily/Brave/Exa", () => {
  assert.equal(isSearchProvider("tavily"), true);
  assert.equal(isSearchProvider("brave-search"), true);
  assert.equal(isSearchProvider("exa"), true);
  assert.equal(isSearchProvider("openai"), false);
  assert.equal(isSearchProvider("custom"), false);
  assert.equal(getProviderSpec("custom").id, "custom");

  const searchPresets = READY_MADE_PROVIDER_PRESETS.filter(
    (p) => p.category === "search"
  );
  const keys = searchPresets.map((p) => p.key);
  assert.ok(keys.includes("tavily"));
  assert.ok(keys.includes("brave-search"));
  assert.ok(keys.includes("exa"));

  // Search providers must be excluded from automated LLM combo tier builders
  const mixedConns = [
    makeConn({
      id: "c_tavily",
      provider: "tavily",
      name: "Tavily",
      defaultModel: "tavily-search",
      availableModels: JSON.stringify(["tavily-search"]),
    }),
    makeConn({
      id: "c_groq",
      provider: "groq",
      name: "Groq",
      defaultModel: "llama-3.3-70b-versatile",
      availableModels: JSON.stringify(["llama-3.3-70b-versatile"]),
    }),
  ];
  const tiers = buildReadyMadeComboTiers("smart-auto", mixedConns);
  assert.equal(tiers.length, 1);
  assert.equal(tiers[0]?.connectionId, "c_groq");
});

test("parseDuckDuckGoHtml unwraps redirect URLs and applies include/exclude domain filters", () => {
  const sampleHtml = `
    <div class="result">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example.com%2Fguide">Example Docs Guide</a>
      <div class="result__snippet">Complete developer guide for unified routing.</div>
    </div>
    <div class="result">
      <a class="result__a" href="https://spam.blocked.org/post">Blocked Post</a>
      <div class="result__snippet">Should be excluded cleanly.</div>
    </div>
    <div class="result">
      <a class="result__a" href="https://github.com/org/repo">Repo Readme</a>
      <a class="result__snippet">Open-source gateway implementation.</a>
    </div>
  `;

  const all = parseDuckDuckGoHtml(sampleHtml, [], ["blocked.org"], 5);
  assert.equal(all.length, 2);
  assert.equal(all[0]?.url, "https://docs.example.com/guide");
  assert.equal(all[0]?.title, "Example Docs Guide");
  assert.equal(all[0]?.content, "Complete developer guide for unified routing.");
  assert.equal(all[1]?.url, "https://github.com/org/repo");

  const scoped = parseDuckDuckGoHtml(sampleHtml, ["github.com"], [], 5);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0]?.url, "https://github.com/org/repo");
});

test("extractReadableContentFromHtml strips scripts/styles, converts to Markdown, and filters by focus query", () => {
  const html = `
    <html>
      <head><title>Routing Benchmark &amp; Docs</title><style>.hidden{display:none}</style></head>
      <body>
        <nav><a href="/home">Home Nav</a></nav>
        <script>window.secret = "ignore-me";</script>
        <h1>Overview of Failover</h1>
        <p>Standard introductory paragraph discussing unrelated baseline metrics in general.</p>
        <h2>Tavily Failover Benchmarks</h2>
        <p>Our gateway achieves 99.95% uptime by rotating Tavily, Brave Search, and Exa keys with automatic circuit cooldowns.</p>
        <ul>
          <li>Supports <a href="https://docs.tavily.com">Tavily API</a> format</li>
        </ul>
      </body>
    </html>
  `;

  const full = extractReadableContentFromHtml(html, "markdown");
  assert.equal(full.title, "Routing Benchmark & Docs");
  assert.ok(!full.content.includes("ignore-me"));
  assert.ok(!full.content.includes("Home Nav"));
  assert.ok(full.content.includes("# Overview of Failover"));
  assert.ok(full.content.includes("[Tavily API](https://docs.tavily.com)"));

  const focused = extractReadableContentFromHtml(
    html,
    "markdown",
    "Tavily circuit cooldowns"
  );
  assert.ok(focused.content.includes("Tavily, Brave Search, and Exa"));
  assert.ok(!focused.content.includes("unrelated baseline metrics"));
});

test("LLM, Search, and Audio presets are disjoint and search/audio providers are blocked from AI combos and LLM routing", async () => {
  assert.equal(
    LLM_PROVIDER_PRESETS.length +
      SEARCH_PROVIDER_PRESETS.length +
      AUDIO_PROVIDER_PRESETS.length,
    READY_MADE_PROVIDER_PRESETS.length
  );
  assert.ok(
    LLM_PROVIDER_PRESETS.every(
      (p) => p.category !== "search" && p.category !== "audio"
    )
  );
  assert.ok(SEARCH_PROVIDER_PRESETS.every((p) => p.category === "search"));
  assert.ok(AUDIO_PROVIDER_PRESETS.every((p) => p.category === "audio"));
  assert.equal(isAudioProvider("elevenlabs"), true);
  assert.equal(isAudioProvider("deepgram"), true);
  assert.equal(isAudioProvider("cartesia"), true);
  assert.equal(isAudioProvider("fish-audio"), true);
  assert.equal(isAudioProvider("openai"), false);
  assert.equal(isNonLlmProvider("elevenlabs"), true);
  assert.equal(isNonLlmProvider("tavily"), true);
  assert.equal(isNonLlmProvider("openai"), false);

  await ensureSchema();
  const uid = "user_search_combo_block";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Search Isolation Test",
    email: "search-isolation@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_iso_tavily",
      userId: uid,
      provider: "tavily",
      name: "Tavily Search",
      defaultModel: "tavily-search",
      encryptedApiKey: encryptSecret("tvly-test-key"),
      isActive: true,
    },
    {
      id: "conn_iso_groq",
      userId: uid,
      provider: "groq",
      name: "Groq LLM",
      defaultModel: "llama-3.3-70b-versatile",
      encryptedApiKey: encryptSecret("gsk-test-key"),
      isActive: true,
    },
  ]);

  const mixedCheck = await validateLlmComboConnections(uid, [
    "conn_iso_groq",
    "conn_iso_tavily",
  ]);
  assert.equal(mixedCheck.ok, false);
  if (!mixedCheck.ok) {
    assert.match(mixedCheck.error, /cannot be added to AI combos/i);
  }

  const llmOnlyCheck = await validateLlmComboConnections(uid, ["conn_iso_groq"]);
  assert.equal(llmOnlyCheck.ok, true);

  const directSearchTarget = await resolveRoutingTarget(uid, "tavily/tavily-search");
  assert.ok(
    directSearchTarget.tiers.every((t) => !isSearchProvider(t.connection.provider))
  );

  const defaultTarget = await resolveRoutingTarget(uid, "unknown-chat-model");
  assert.ok(
    defaultTarget.tiers.every((t) => !isSearchProvider(t.connection.provider))
  );
  assert.equal(defaultTarget.tiers[0]?.connection.id, "conn_iso_groq");
});

test("built-in auto model ID routes with intent_auto across active LLM connections and excludes search providers", async () => {
  await ensureSchema();
  const uid = "user_builtin_auto_test";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Builtin Auto Test",
    email: "builtin-auto@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_auto_tavily",
      userId: uid,
      provider: "tavily",
      name: "Tavily Search",
      defaultModel: "tavily-search",
      encryptedApiKey: encryptSecret("tvly-auto-key"),
      isActive: true,
    },
    {
      id: "conn_auto_groq",
      userId: uid,
      provider: "groq",
      name: "Groq Fast",
      baseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "llama-3.1-8b-instant",
      availableModels: JSON.stringify(["llama-3.1-8b-instant"]),
      encryptedApiKey: encryptSecret("gsk-auto-key"),
      isActive: true,
      lastLatencyMs: 120,
    },
    {
      id: "conn_auto_openai",
      userId: uid,
      provider: "openai",
      name: "OpenAI Flagship",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-6.2-sol",
      availableModels: JSON.stringify(["gpt-6.2-sol"]),
      encryptedApiKey: encryptSecret("sk-auto-key"),
      isActive: true,
      lastLatencyMs: 380,
    },
  ]);

  const target = await resolveRoutingTarget(uid, "auto");
  assert.equal(target.matchedVia, "builtin_auto");
  assert.equal(target.combo, null);
  assert.ok(target.tiers.length >= 2);
  assert.ok(target.tiers.every((t) => !isSearchProvider(t.connection.provider)));

  const prefixedTarget = await resolveRoutingTarget(uid, "as-router/auto");
  assert.equal(prefixedTarget.matchedVia, "builtin_auto");
  assert.equal(
    await isModelAllowedForKey("auto", uid, "as-router/auto"),
    true
  );

  const originalFetch = globalThis.fetch;
  let calledUrl = "";
  let sentModel = "";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calledUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
    sentModel = body.model || "";
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "Routed via auto!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 6, completion_tokens: 4 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const res = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "auto",
        messages: [{ role: "user", content: "Hi" }],
        stream: false,
      },
    });
    assert.equal(res.comboName, "auto");
    assert.equal(res.content, "Routed via auto!");
    assert.equal(res.resolvedProvider, "groq");
    assert.equal(res.resolvedModel, "llama-3.1-8b-instant");
    assert.ok(calledUrl.includes("api.groq.com"));
    assert.equal(sentModel, "llama-3.1-8b-instant");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Built-in 'claude' virtual model routes across active LLM providers and always picks the best flagship model", async () => {
  await ensureSchema();
  const uid = "usr_builtin_claude";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Builtin Claude Test",
    email: "builtin-claude@example.com",
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_claude_tavily",
      userId: uid,
      provider: "tavily",
      name: "Tavily Search",
      defaultModel: "tavily-search",
      encryptedApiKey: encryptSecret("tvly-claude-key"),
      isActive: true,
    },
    {
      id: "conn_claude_groq",
      userId: uid,
      provider: "groq",
      name: "Groq Fast",
      baseUrl: "https://api.groq.com/openai/v1",
      defaultModel: "llama-3.1-8b-instant",
      availableModels: JSON.stringify(["llama-3.1-8b-instant"]),
      encryptedApiKey: encryptSecret("gsk-claude-key"),
      isActive: true,
      lastLatencyMs: 90,
    },
    {
      id: "conn_claude_openai",
      userId: uid,
      provider: "openai",
      name: "OpenAI Flagship",
      baseUrl: "https://api.openai.com/v1",
      defaultModel: "gpt-6.2-sol",
      availableModels: JSON.stringify(["gpt-6.2-sol"]),
      encryptedApiKey: encryptSecret("sk-claude-key"),
      isActive: true,
      lastLatencyMs: 380,
    },
  ]);

  const target = await resolveRoutingTarget(uid, "claude");
  assert.equal(target.matchedVia, "builtin_claude");
  assert.equal(target.combo, null);
  assert.ok(target.tiers.length >= 2);
  assert.ok(target.tiers.every((t) => !isSearchProvider(t.connection.provider)));

  const prefixedTarget = await resolveRoutingTarget(uid, "as-router/claude");
  assert.equal(prefixedTarget.matchedVia, "builtin_claude");
  assert.equal(
    await isModelAllowedForKey("claude", uid, "as-router/claude"),
    true
  );

  const originalFetch = globalThis.fetch;
  let calledUrl = "";
  let sentModel = "";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calledUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
    sentModel = body.model || "";
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "Routed via best claude!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 6, completion_tokens: 4 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const res = await executeGatewayChatCompletion({
      userId: uid,
      apiKeyId: null,
      apiKeyPrefix: null,
      request: {
        model: "claude",
        messages: [{ role: "user", content: "Hi" }],
        stream: false,
      },
    });
    assert.equal(res.comboName, "claude");
    assert.equal(res.content, "Routed via best claude!");
    assert.equal(res.resolvedProvider, "openai");
    assert.equal(res.resolvedModel, "gpt-6.2-astra");
    assert.ok(calledUrl.includes("api.openai.com"));
    assert.equal(sentModel, "gpt-6.2-astra");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("testConnectionModelsBatch and removeConnectionModels check all models and delete failed ones cleanly", async () => {
  await ensureSchema();
  const uid = "usr_model_batch_check";
  await db.delete(user).where(eq(user.id, uid));
  await db.insert(user).values({
    id: uid,
    name: "Batch Model Check",
    email: "batch-check@example.com",
  });

  await db.insert(providerConnections).values({
    id: "conn_batch_openai",
    userId: uid,
    provider: "openai",
    name: "OpenAI Batch",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "broken-model-404",
    availableModels: JSON.stringify(["broken-model-404", "gpt-6.2-sol"]),
    encryptedApiKey: encryptSecret("sk-batch-key"),
    isActive: true,
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || "{}")) as { model?: string };
    if (body.model === "broken-model-404") {
      return new Response(
        JSON.stringify({ error: { message: "Model broken-model-404 not found" } }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 1 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const checked = await testConnectionModelsBatch(uid, "conn_batch_openai", [
      "broken-model-404",
      "gpt-6.2-sol",
    ]);
    assert.equal(checked.results.length, 2);
    const failed = checked.results.find((r) => r.model === "broken-model-404");
    const working = checked.results.find((r) => r.model === "gpt-6.2-sol");
    assert.equal(failed?.ok, false);
    assert.ok(failed?.error?.includes("broken-model-404 not found"));
    assert.equal(working?.ok, true);
    assert.equal(checked.connection?.modelHealth["gpt-6.2-sol"]?.ok, true);
    assert.equal(checked.connection?.modelHealth["broken-model-404"]?.ok, false);

    // Delete only the failed model; working model stays & defaultModel updates
    const removedOne = await removeConnectionModels(uid, "conn_batch_openai", [
      "broken-model-404",
    ]);
    assert.equal(removedOne.ok, true);
    assert.equal(removedOne.removedCount, 1);
    assert.equal(removedOne.remainingCount, 1);
    assert.equal(removedOne.deactivated, false);
    assert.deepEqual(removedOne.connection?.availableModels, ["gpt-6.2-sol"]);
    assert.equal(removedOne.connection?.defaultModel, "gpt-6.2-sol");
    assert.equal(removedOne.connection?.modelHealth["broken-model-404"], undefined);

    // Delete the final remaining model; connection should deactivate cleanly
    const removedLast = await removeConnectionModels(uid, "conn_batch_openai", [
      "gpt-6.2-sol",
    ]);
    assert.equal(removedLast.deactivated, true);
    assert.equal(removedLast.remainingCount, 0);
    assert.equal(removedLast.connection?.isActive, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("hasFreeModelSuffix and fetchProviderModels(freeOnly) only import models ending with 'free'", async () => {
  assert.equal(hasFreeModelSuffix("deepseek/deepseek-r1:free"), true);
  assert.equal(hasFreeModelSuffix("meta-llama/llama-3.3-70b-instruct:FREE"), true);
  assert.equal(hasFreeModelSuffix("openrouter/free"), true);
  assert.equal(hasFreeModelSuffix("qwen3-coder-free"), true);
  assert.equal(hasFreeModelSuffix("model_free"), true);
  assert.equal(hasFreeModelSuffix("openrouter/auto"), false);
  assert.equal(hasFreeModelSuffix("free-model-paid"), false);
  assert.equal(hasFreeModelSuffix("gemini-2.5-flash"), false);
  assert.equal(hasFreeModelSuffix("carefree"), false);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(
      JSON.stringify({
        data: [
          { id: "openrouter/auto", pricing: { prompt: "0", completion: "0" } },
          { id: "gpt-4o-mini", free: true },
          { id: "free-tier-model-v1" },
          { id: "deepseek/deepseek-r1:free", pricing: { prompt: "0", completion: "0" } },
          { id: "qwen/qwen3-coder-free" },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    const models = await fetchProviderModels({
      provider: "openrouter",
      apiKey: "sk-or-test",
      baseUrl: "https://openrouter.ai/api/v1",
      freeOnly: true,
    });
    assert.deepEqual(models, [
      "deepseek/deepseek-r1:free",
      "qwen/qwen3-coder-free",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /v1/responses translates Responses API payloads and supports JSON and SSE streaming", async () => {
  const normalized = normalizeResponsesBodyToChatRequest({
    model: "auto",
    instructions: "You are Codex.",
    max_output_tokens: 512,
    input: [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Follow repo style." }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Read package.json" }],
      },
      {
        type: "function_call",
        call_id: "call_read_1",
        name: "read_file",
        arguments: '{"path":"package.json"}',
      },
      {
        type: "function_call_output",
        call_id: "call_read_1",
        output: '{"name":"asroute"}',
      },
    ],
    tools: [
      {
        type: "function",
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    ],
    tool_choice: { type: "function", name: "read_file" },
    text: { format: { type: "json_object" } },
  });

  assert.equal(normalized.max_tokens, 512);
  assert.deepEqual(normalized.response_format, { type: "json_object" });
  assert.equal(normalized.tools?.[0]?.function.name, "read_file");
  assert.deepEqual(normalized.tool_choice, {
    type: "function",
    function: { name: "read_file" },
  });
  assert.equal(normalized.messages.length, 5);
  assert.equal(normalized.messages[0]?.role, "system");
  assert.equal(normalized.messages[1]?.role, "system");
  assert.equal(normalized.messages[2]?.role, "user");
  assert.equal(normalized.messages[3]?.role, "assistant");
  assert.equal(normalized.messages[3]?.tool_calls?.[0]?.id, "call_read_1");
  assert.equal(normalized.messages[4]?.role, "tool");
  assert.equal(normalized.messages[4]?.tool_call_id, "call_read_1");

  await ensureSchema();
  const uid = "usr_responses_test";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "Responses Tester",
    email: "responses-test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await db.insert(providerConnections).values({
    id: "conn_resp_openai",
    userId: uid,
    provider: "openai",
    name: "OpenAI Responses Test",
    encryptedApiKey: encryptSecret("sk-resp-test-key"),
    defaultModel: "gpt-6.2-sol",
    availableModels: JSON.stringify(["gpt-6.2-sol"]),
    isActive: true,
    createdAt: new Date(),
  });

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_responses_test",
    userId: uid,
    name: "Codex CLI Test Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    isActive: true,
    createdAt: new Date(),
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", gatewayRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    const reqBody = JSON.parse(String(init?.body || "{}")) as { stream?: boolean };
    if (reqBody.stream) {
      const sse =
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Codex!" } }] })}\n\n` +
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        })}\n\n` +
        `data: [DONE]\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "Hello non-stream!" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    // 1) Non-streaming JSON response
    const jsonRes = await originalFetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "auto",
        input: "Hello",
      }),
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = (await jsonRes.json()) as {
      object: string;
      status: string;
      output_text: string;
      output: Array<{ type: string; content: Array<{ type: string; text: string }> }>;
      usage: { input_tokens: number; output_tokens: number; total_tokens: number };
    };
    assert.equal(jsonBody.object, "response");
    assert.equal(jsonBody.status, "completed");
    assert.equal(jsonBody.output_text, "Hello non-stream!");
    assert.equal(jsonBody.output[0]?.type, "message");
    assert.equal(jsonBody.output[0]?.content[0]?.text, "Hello non-stream!");
    assert.equal(jsonBody.usage.total_tokens, 8);

    // 2) Streaming SSE response
    const streamRes = await originalFetch(`${baseUrl}/v1/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "auto",
        input: "Hello stream",
        stream: true,
      }),
    });
    assert.equal(streamRes.status, 200);
    const sseText = await streamRes.text();
    assert.ok(sseText.includes("event: response.created"));
    assert.ok(sseText.includes("event: response.output_text.delta"));
    assert.ok(sseText.includes('"delta":"Hello "'));
    assert.ok(sseText.includes('"delta":"Codex!"'));
    assert.ok(sseText.includes("event: response.completed"));
    assert.ok(sseText.includes('"output_text":"Hello Codex!"'));
    assert.ok(!sseText.includes("[DONE]"));
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /v1/audio/speech and /v1/tts validate input, map voices, and return synthesized audio", async () => {
  assert.equal(resolveGeminiTtsVoice("alloy"), "Kore");
  assert.equal(resolveGeminiTtsVoice("nova"), "Zephyr");
  assert.equal(resolveGeminiTtsVoice("puck"), "Puck");
  assert.equal(resolveGeminiTtsVoice("unknown-voice"), "Kore");

  const wav = wrapPcm16LeAsWav(Buffer.from([1, 2, 3, 4]), 24000, 1);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.length, 48);

  await ensureSchema();
  const uid = "usr_tts_test";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "TTS Tester",
    email: "tts-test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await db.insert(providerConnections).values({
    id: "conn_tts_openai",
    userId: uid,
    provider: "openai",
    name: "OpenAI TTS Test",
    encryptedApiKey: encryptSecret("sk-tts-test-key"),
    defaultModel: "gpt-4o-mini-tts",
    availableModels: JSON.stringify(["gpt-4o-mini-tts", "tts-1"]),
    isActive: true,
    createdAt: new Date(),
  });

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_tts_test",
    userId: uid,
    name: "Voice Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    isActive: true,
    createdAt: new Date(),
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", gatewayRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const fakeMp3Bytes = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02]);
  const originalFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    capturedBodies.push(
      JSON.parse(String(init?.body || "{}")) as Record<string, unknown>
    );
    return new Response(fakeMp3Bytes, {
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
    });
  }) as typeof fetch;

  try {
    // 1) Reject empty input
    const badRes = await originalFetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({ model: "auto", input: "   " }),
    });
    assert.equal(badRes.status, 400);

    // 2) Reject invalid response_format
    const badFmtRes = await originalFetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "auto",
        input: "Hello voice",
        response_format: "ogg_invalid",
      }),
    });
    assert.equal(badFmtRes.status, 400);

    // 3) Valid OpenAI-compatible TTS via /v1/audio/speech
    const okRes = await originalFetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "auto",
        voice: "nova",
        input: "Welcome to AS ROUTER voice.",
        response_format: "mp3",
        speed: 1.1,
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "audio/mpeg");
    assert.equal(okRes.headers.get("x-asrouter-provider"), "openai");
    assert.equal(okRes.headers.get("x-asrouter-model"), "gpt-4o-mini-tts");
    const audioBuf = Buffer.from(await okRes.arrayBuffer());
    assert.deepEqual(audioBuf, fakeMp3Bytes);
    assert.equal(capturedBodies[0]?.voice, "nova");
    assert.equal(capturedBodies[0]?.speed, 1.1);

    // 4) Alias /v1/tts works identically
    const aliasRes = await originalFetch(`${baseUrl}/v1/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        input: "Testing alias endpoint.",
      }),
    });
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.headers.get("content-type"), "audio/mpeg");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("dedicated audio providers are isolated from LLM chat routing and routed cleanly on /v1/audio/speech", async () => {
  const audioAndLlm = [
    makeConn({
      id: "c_el",
      provider: "elevenlabs",
      name: "ElevenLabs",
      defaultModel: "eleven_flash_v2_5",
      availableModels: JSON.stringify(["eleven_flash_v2_5"]),
    }),
    makeConn({
      id: "c_openai",
      provider: "openai",
      name: "OpenAI",
      defaultModel: "gpt-4.1-mini",
      availableModels: JSON.stringify(["gpt-4.1-mini"]),
    }),
  ];
  const comboTiersBuilt = buildReadyMadeComboTiers("smart-auto", audioAndLlm);
  assert.equal(comboTiersBuilt.length, 1);
  assert.equal(comboTiersBuilt[0]?.connectionId, "c_openai");

  await ensureSchema();
  const uid = "usr_audio_eleven_test";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "ElevenLabs Tester",
    email: "eleven-test@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await db.insert(providerConnections).values({
    id: "conn_eleven_only",
    userId: uid,
    provider: "elevenlabs",
    name: "ElevenLabs Primary",
    encryptedApiKey: encryptSecret("sk_el_test_secret"),
    defaultModel: "eleven_flash_v2_5",
    availableModels: JSON.stringify(["eleven_flash_v2_5"]),
    isActive: true,
    createdAt: new Date(),
  });

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_eleven_test",
    userId: uid,
    name: "ElevenLabs Voice Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    isActive: true,
    createdAt: new Date(),
  });

  const chatTarget = await resolveRoutingTarget(uid, "auto");
  assert.equal(chatTarget?.tiers.length ?? 0, 0);

  const app = express();
  app.use(express.json());
  app.use("/v1", gatewayRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x01]);
  const originalFetch = globalThis.fetch;
  const seenRequests: Array<{ url: string; xiKey: string | null; body: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    seenRequests.push({
      url: targetUrl,
      xiKey: headers.get("xi-api-key"),
      body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown>,
    });
    return new Response(fakeMp3, {
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
    });
  }) as typeof fetch;

  try {
    const res = await originalFetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "auto",
        voice: "alloy",
        input: "Hello from ElevenLabs!",
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    assert.equal(res.headers.get("x-asrouter-provider"), "elevenlabs");
    assert.equal(res.headers.get("x-asrouter-model"), "eleven_flash_v2_5");
    assert.equal(seenRequests.length, 1);
    assert.ok(seenRequests[0]?.url.includes("/text-to-speech/"));
    assert.equal(seenRequests[0]?.xiKey, "sk_el_test_secret");
    assert.equal(seenRequests[0]?.body.model_id, "eleven_flash_v2_5");
    assert.equal(seenRequests[0]?.body.text, "Hello from ElevenLabs!");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("GET /v1/providers, GET /v1/voices, POST /v1/text, and POST /v1/tts provider field work end-to-end", async () => {
  await ensureSchema();
  const uid = "usr_extra_gateway_endpoints";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "Gateway Endpoints Tester",
    email: "gateway-endpoints@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const openaiSecret = "sk-secret-openai-do-not-leak";
  const deepgramSecret = "dg-secret-key-do-not-leak";
  const elevenSecret = "el-secret-key-do-not-leak";

  await db.insert(providerConnections).values([
    {
      id: "conn_ep_openai",
      userId: uid,
      provider: "openai",
      name: "OpenAI LLM & TTS",
      encryptedApiKey: encryptSecret(openaiSecret),
      defaultModel: "gpt-4.1-mini",
      availableModels: JSON.stringify(["gpt-4.1-mini", "gpt-4o-mini-tts"]),
      isActive: true,
      createdAt: new Date(),
    },
    {
      id: "conn_ep_deepgram",
      userId: uid,
      provider: "deepgram",
      name: "Deepgram Voice",
      encryptedApiKey: encryptSecret(deepgramSecret),
      defaultModel: "aura-2-thalia-en",
      availableModels: JSON.stringify(["aura-2-thalia-en"]),
      isActive: true,
      createdAt: new Date(),
    },
    {
      id: "conn_ep_elevenlabs",
      userId: uid,
      provider: "elevenlabs",
      name: "ElevenLabs Voice",
      encryptedApiKey: encryptSecret(elevenSecret),
      defaultModel: "eleven_flash_v2_5",
      availableModels: JSON.stringify(["eleven_flash_v2_5"]),
      isActive: true,
      createdAt: new Date(),
    },
    {
      id: "conn_ep_tavily",
      userId: uid,
      provider: "tavily",
      name: "Tavily Search",
      encryptedApiKey: encryptSecret("tvly-secret-do-not-leak"),
      defaultModel: "tavily-search",
      availableModels: JSON.stringify(["tavily-search"]),
      isActive: true,
      createdAt: new Date(),
    },
  ]);

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_ep_test",
    userId: uid,
    name: "Gateway All-Endpoints Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    isActive: true,
    createdAt: new Date(),
  });

  const app = express();
  app.use(express.json());
  app.use("/v1", gatewayRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const fakeAudio = Buffer.from([0x49, 0x44, 0x33, 0x05, 0x06]);
  const originalFetch = globalThis.fetch;
  const seenUpstream: Array<{
    url: string;
    method: string;
    auth: string | null;
    body?: Record<string, unknown>;
  }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers);
    const method = (init?.method || "GET").toUpperCase();
    const parsedBody = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    seenUpstream.push({
      url: targetUrl,
      method,
      auth: headers.get("authorization") || headers.get("xi-api-key"),
      body: parsedBody,
    });

    if (targetUrl.includes("api.elevenlabs.io") && targetUrl.endsWith("/voices")) {
      return new Response(
        JSON.stringify({
          voices: [
            {
              voice_id: "el_voice_custom_1",
              name: "Aria Live",
              labels: { language: "en" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (targetUrl.includes("api.deepgram.com") && targetUrl.includes("/speak")) {
      return new Response(fakeAudio, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }

    if (targetUrl.includes("/chat/completions")) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "Text endpoint works!" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  try {
    // 1) GET /v1/providers requires auth
    const unauthProviders = await originalFetch(`${baseUrl}/v1/providers`);
    assert.equal(unauthProviders.status, 401);

    // 2) GET /v1/providers returns all active providers cleanly without secret leakage
    const providersRes = await originalFetch(`${baseUrl}/v1/providers`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(providersRes.status, 200);
    const providersRawText = await providersRes.text();
    assert.ok(!providersRawText.includes(openaiSecret));
    assert.ok(!providersRawText.includes(deepgramSecret));
    assert.ok(!providersRawText.includes(elevenSecret));
    const providersJson = JSON.parse(providersRawText) as {
      object: string;
      data: Array<{ provider: string; kind: string; capabilities: { tts: boolean; chat: boolean; search: boolean } }>;
    };
    assert.equal(providersJson.object, "list");
    assert.equal(providersJson.data.length, 4);

    // Filter by ?kind=audio
    const audioProvidersRes = await originalFetch(`${baseUrl}/v1/providers?kind=audio`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(audioProvidersRes.status, 200);
    const audioProvidersJson = (await audioProvidersRes.json()) as {
      data: Array<{ provider: string; kind: string }>;
    };
    assert.deepEqual(
      audioProvidersJson.data.map((p) => p.provider).sort(),
      ["deepgram", "elevenlabs"]
    );

    // Invalid kind -> 400
    const badKindRes = await originalFetch(`${baseUrl}/v1/providers?kind=invalid`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(badKindRes.status, 400);

    // 3) GET /v1/voices lists voices across TTS connections & filters by ?provider=
    const voicesRes = await originalFetch(`${baseUrl}/v1/voices`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(voicesRes.status, 200);
    const voicesJson = (await voicesRes.json()) as {
      object: string;
      voices: Array<{ id: string; voice_id: string; name: string; provider: string }>;
    };
    assert.equal(voicesJson.object, "list");
    assert.ok(voicesJson.voices.some((v) => v.provider === "elevenlabs" && v.id === "el_voice_custom_1"));
    assert.ok(voicesJson.voices.some((v) => v.provider === "deepgram" && v.id === "aura-2-thalia-en"));
    assert.ok(voicesJson.voices.some((v) => v.provider === "openai" && v.id === "alloy"));

    const dgVoicesRes = await originalFetch(`${baseUrl}/v1/voices?provider=deepgram`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    assert.equal(dgVoicesRes.status, 200);
    const dgVoicesJson = (await dgVoicesRes.json()) as {
      voices: Array<{ provider: string }>;
    };
    assert.ok(dgVoicesJson.voices.length > 0);
    assert.ok(dgVoicesJson.voices.every((v) => v.provider === "deepgram"));

    // 4) POST /v1/text validates prompt and forwards system_prompt + prompt
    const badTextRes = await originalFetch(`${baseUrl}/v1/text`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({ model: "auto", prompt: "   " }),
    });
    assert.equal(badTextRes.status, 400);

    const textRes = await originalFetch(`${baseUrl}/v1/text`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "openai/gpt-4.1-mini",
        system_prompt: "You are concise.",
        prompt: "Say hi!",
      }),
    });
    assert.equal(textRes.status, 200);
    const textJson = (await textRes.json()) as {
      object: string;
      text: string;
      content: string;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    assert.equal(textJson.object, "text.completion");
    assert.equal(textJson.text, "Text endpoint works!");
    assert.equal(textJson.content, "Text endpoint works!");
    assert.equal(textJson.usage.total_tokens, 13);
    const chatUpstream = seenUpstream.find((u) => u.url.includes("/chat/completions"));
    assert.ok(chatUpstream);
    assert.deepEqual(chatUpstream.body?.messages, [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Say hi!" },
    ]);

    // 5) POST /v1/tts with explicit provider routes directly to Deepgram even with ElevenLabs connected
    const ttsDeepgramRes = await originalFetch(`${baseUrl}/v1/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        provider: "deepgram",
        model: "aura-2-thalia-en",
        voice: "aura-2-thalia-en",
        text: "Hello from Deepgram TTS!",
      }),
    });
    assert.equal(ttsDeepgramRes.status, 200);
    assert.equal(ttsDeepgramRes.headers.get("x-asrouter-provider"), "deepgram");
    assert.equal(ttsDeepgramRes.headers.get("x-asrouter-model"), "aura-2-thalia-en");
    const dgReq = seenUpstream.find((u) => u.url.includes("api.deepgram.com"));
    assert.ok(dgReq);
    assert.equal(dgReq.auth, `Token ${deepgramSecret}`);
    assert.equal(dgReq.body?.text, "Hello from Deepgram TTS!");

    // Unknown/unconnected provider on /v1/tts -> 404 (no silent fallback)
    const ttsMissingRes = await originalFetch(`${baseUrl}/v1/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        provider: "cartesia",
        model: "auto",
        text: "Should fail cleanly",
      }),
    });
    assert.equal(ttsMissingRes.status, 404);
    const ttsMissingJson = (await ttsMissingRes.json()) as { error: string };
    assert.equal(typeof ttsMissingJson.error, "string");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Android As Studio endpoints support x-api-key, root paths, dual-type /models, rich /voices, voice_clone, and extended TTS params", async () => {
  await ensureSchema();
  const uid = "usr_as_studio_android";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "As Studio Android",
    email: "as-studio@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_as_gemini",
      userId: uid,
      provider: "gemini",
      name: "Gemini",
      encryptedApiKey: encryptSecret("AIzaTestGeminiKey"),
      defaultModel: "gemini-4-hydrogen",
      availableModels: JSON.stringify(["gemini-4-hydrogen"]),
      isActive: true,
      createdAt: new Date(),
    },
    {
      id: "conn_as_eleven",
      userId: uid,
      provider: "elevenlabs",
      name: "ElevenLabs",
      encryptedApiKey: encryptSecret("el_android_key"),
      defaultModel: "eleven_multilingual_v2",
      availableModels: JSON.stringify(["eleven_multilingual_v2", "eleven_flash_v2_5"]),
      isActive: true,
      createdAt: new Date(),
    },
    {
      id: "conn_as_fish",
      userId: uid,
      provider: "fish-audio",
      name: "Fish Audio",
      encryptedApiKey: encryptSecret("fa_android_key"),
      defaultModel: "speech-1.6",
      availableModels: JSON.stringify(["speech-1.6"]),
      isActive: true,
      createdAt: new Date(),
    },
  ]);

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_as_studio",
    userId: uid,
    name: "As Studio Mobile Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    isActive: true,
    createdAt: new Date(),
  });

  // Mount gatewayRouter on both /v1 and root aliases (matching server.ts)
  const app = express();
  app.use(express.json({ limit: "20mb" }));
  app.use("/v1", gatewayRouter);
  const rootPaths = new Set(["/providers", "/models", "/voices", "/tts", "/text", "/audio/speech"]);
  app.use((req, res, next) => {
    if (rootPaths.has(req.path)) return gatewayRouter(req, res, next);
    return next();
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x09, 0x0a]);
  const originalFetch = globalThis.fetch;
  const upstreamCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.startsWith(baseUrl)) {
      return originalFetch(input, init);
    }

    let parsedBody: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") {
      try {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        // non-JSON body
      }
    }
    upstreamCalls.push({ url: targetUrl, body: parsedBody });

    if (targetUrl.includes("api.elevenlabs.io")) {
      return new Response(fakeMp3, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    if (targetUrl.includes("api.fish.audio")) {
      return new Response(fakeMp3, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    if (targetUrl.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "[calm] Welcome to As Studio!" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 6 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  try {
    // 1) Root GET /providers with x-api-key header
    const provRes = await originalFetch(`${baseUrl}/providers`, {
      headers: { "x-api-key": rawKey },
    });
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as {
      providers: Array<{ id: string; name: string; description: string; status: string }>;
    };
    assert.equal(provJson.providers.length, 3);
    assert.ok(provJson.providers.every((p) => p.status === "active" && Boolean(p.description)));

    // 2) Root GET /models returns both type="tts" and type="text" with metadata
    const modelsRes = await originalFetch(`${baseUrl}/models`, {
      headers: { "x-api-key": rawKey },
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as {
      models: Array<{
        id: string;
        provider: string;
        name: string;
        type: string;
        supported_parameters: string[];
        output_formats: string[];
      }>;
    };
    const ttsModel = modelsJson.models.find(
      (m) => m.type === "tts" && m.provider === "elevenlabs" && m.id === "eleven_multilingual_v2"
    );
    const textModel = modelsJson.models.find(
      (m) => m.type === "text" && m.provider === "gemini" && m.id === "gemini-4-hydrogen"
    );
    assert.ok(ttsModel);
    assert.ok(ttsModel.supported_parameters.includes("stability"));
    assert.ok(ttsModel.supported_parameters.includes("similarity_boost"));
    assert.ok(ttsModel.output_formats.includes("mp3"));
    assert.ok(textModel);

    // 3) Root GET /voices returns rich Android schema fields
    const voicesRes = await originalFetch(`${baseUrl}/voices?provider=elevenlabs`, {
      headers: { "x-api-key": rawKey },
    });
    assert.equal(voicesRes.status, 200);
    const voicesJson = (await voicesRes.json()) as {
      voices: Array<{
        id: string;
        name: string;
        provider: string;
        model: string;
        language: string;
        gender: string;
        preview_url: string;
        tags: string[];
        description: string;
      }>;
    };
    assert.ok(voicesJson.voices.length > 0);
    const firstVoice = voicesJson.voices[0]!;
    assert.ok(firstVoice.id);
    assert.ok(firstVoice.name);
    assert.equal(firstVoice.provider, "elevenlabs");
    assert.ok(Array.isArray(firstVoice.tags));
    assert.ok(firstVoice.gender);
    assert.ok(firstVoice.language);
    assert.ok(firstVoice.description);

    // 4) POST /tts forwards ElevenLabs stability/similarity_boost/style/language & returns base64 JSON when requested
    const elevenTtsRes = await originalFetch(`${baseUrl}/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": rawKey,
      },
      body: JSON.stringify({
        text: "আসসালামু আলাইকুম As Studio!",
        provider: "elevenlabs",
        model: "eleven_multilingual_v2",
        voice: "21m00Tcm4TlvDq8ikWAM",
        stability: 0.65,
        similarity_boost: 0.85,
        style: 0.35,
        speed: 1.05,
        language: "bn-BD",
        output_format: "mp3",
        return_base64: true,
      }),
    });
    assert.equal(elevenTtsRes.status, 200);
    const elevenTtsJson = (await elevenTtsRes.json()) as {
      audio_base64: string;
      format: string;
      provider: string;
    };
    assert.equal(elevenTtsJson.format, "mp3");
    assert.equal(elevenTtsJson.provider, "elevenlabs");
    assert.equal(
      Buffer.from(elevenTtsJson.audio_base64, "base64").compare(fakeMp3),
      0
    );
    const elCall = upstreamCalls.find((c) => c.url.includes("/text-to-speech/"));
    assert.ok(elCall?.body);
    assert.deepEqual(elCall.body.voice_settings, {
      stability: 0.65,
      similarity_boost: 0.85,
      style: 0.35,
      speed: 1.05,
    });
    assert.equal(elCall.body.language_code, "bn");

    // 5) POST /tts with voice_clone=true & reference_audio routes to Fish Audio with references
    const refBase64 = Buffer.from("fake-wav-bytes").toString("base64");
    const cloneRes = await originalFetch(`${baseUrl}/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": rawKey,
      },
      body: JSON.stringify({
        text: "Cloned Bengali voice test",
        provider: "fish-audio",
        model: "speech-1.6",
        voice_clone: true,
        reference_audio: `data:audio/wav;base64,${refBase64}`,
        reference_text: "Sample prompt",
        output_format: "wav",
      }),
    });
    assert.equal(cloneRes.status, 200);
    const fishCall = upstreamCalls.find((c) => c.url.includes("api.fish.audio/v1/tts"));
    assert.ok(fishCall?.body);
    assert.deepEqual(fishCall.body.references, [
      { audio: refBase64, text: "Sample prompt" },
    ]);

    // voice_clone=true without reference_audio -> 400 with string { error }
    const badCloneRes = await originalFetch(`${baseUrl}/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": rawKey,
      },
      body: JSON.stringify({
        text: "Missing ref audio",
        voice_clone: true,
      }),
    });
    assert.equal(badCloneRes.status, 400);
    const badCloneJson = (await badCloneRes.json()) as { error: string };
    assert.equal(typeof badCloneJson.error, "string");

    // 6) Root POST /text supports max_output_tokens & returns { text }
    const textRes = await originalFetch(`${baseUrl}/text`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": rawKey,
      },
      body: JSON.stringify({
        provider: "gemini",
        model: "gemini-4-hydrogen",
        system_prompt: "Add expression tags.",
        prompt: "Welcome to As Studio!",
        temperature: 0.4,
        max_output_tokens: 150,
      }),
    });
    assert.equal(textRes.status, 200);
    const textJson = (await textRes.json()) as { text: string };
    assert.equal(textJson.text, "[calm] Welcome to As Studio!");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Netlify serverless handler, /v1/audio/models, /v1/audio/providers, Fish Audio s2.1-pro-free, and live /v1/voices work end-to-end", async () => {
  await ensureSchema();
  const uid = "usr_netlify_audio_test";
  await db.delete(providerConnections).where(eq(providerConnections.userId, uid));
  await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.userId, uid));
  await db.delete(user).where(eq(user.id, uid));

  await db.insert(user).values({
    id: uid,
    name: "Netlify Audio User",
    email: "netlify-audio@example.com",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await db.insert(providerConnections).values([
    {
      id: "conn_nf_fish",
      userId: uid,
      provider: "fish-audio",
      name: "Fish Audio",
      encryptedApiKey: encryptSecret("fa_netlify_key"),
      defaultModel: "s2.1-pro-free",
      availableModels: JSON.stringify(["s2.1-pro-free", "speech-1.6"]),
      isActive: true,
      createdAt: new Date(),
    },
  ]);

  const { rawKey, keyHash, keyPrefix } = generateGatewayApiKey();
  await db.insert(gatewayApiKeys).values({
    id: "gkey_nf_audio",
    userId: uid,
    name: "Netlify Audio Key",
    keyPrefix,
    keyHash,
    allowedCombo: "*",
    freeOnly: true,
    isActive: true,
    createdAt: new Date(),
  });

  const prevNetlifyEnv = process.env.NETLIFY;
  process.env.NETLIFY = "true";
  const { handler: netlifyHandler } = await import(
    "../../../netlify/functions/api.ts"
  );

  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x11, 0x22]);
  const originalFetch = globalThis.fetch;
  const fishCalls: Array<{ url: string; modelHeader: string | null }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const targetUrl = typeof input === "string" ? input : input.toString();
    if (targetUrl.includes("api.fish.audio/v1/tts")) {
      const headers = new Headers(init?.headers);
      fishCalls.push({ url: targetUrl, modelHeader: headers.get("model") });
      return new Response(fakeMp3, {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    if (targetUrl.includes("api.fish.audio/model")) {
      return new Response(
        JSON.stringify({
          items: [
            {
              _id: "fish_bn_narrator_1",
              title: "Bangla Storyteller",
              languages: ["bn-BD"],
              tags: ["narration", "bengali"],
              description: "Expressive Bengali narrator",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  try {
    // 1) Netlify rewritten GET /v1/audio/providers (event.path is "/.netlify/functions/api" while rawUrl holds true path)
    const nfProvidersRes = (await netlifyHandler(
      {
        httpMethod: "GET",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/audio/providers",
        headers: {
          "x-api-key": rawKey,
          host: "asroute.netlify.app",
        },
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as { statusCode: number; body: string };
    assert.equal(nfProvidersRes.statusCode, 200);
    const nfProvJson = JSON.parse(nfProvidersRes.body) as {
      providers: Array<{ id: string; provider: string; default_model: string; models: string[] }>;
    };
    assert.equal(nfProvJson.providers.length, 1);
    assert.equal(nfProvJson.providers[0]!.provider, "fish-audio");
    assert.equal(nfProvJson.providers[0]!.default_model, "s2.1-pro-free");
    assert.ok(nfProvJson.providers[0]!.models.includes("s2.1-pro-free"));

    // 2) Netlify rewritten GET /v1/audio/models
    const nfModelsRes = (await netlifyHandler(
      {
        httpMethod: "GET",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/audio/models",
        headers: {
          "x-api-key": rawKey,
          host: "asroute.netlify.app",
        },
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as { statusCode: number; body: string };
    assert.equal(nfModelsRes.statusCode, 200);
    const nfModelsJson = JSON.parse(nfModelsRes.body) as {
      models: Array<{ id: string; provider: string; type: string }>;
    };
    assert.ok(
      nfModelsJson.models.some(
        (m) => m.id === "s2.1-pro-free" && m.provider === "fish-audio" && m.type === "tts"
      )
    );

    // 3) Netlify rewritten GET /v1/voices returns live + curated Fish Audio voices
    const nfVoicesRes = (await netlifyHandler(
      {
        httpMethod: "GET",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/voices",
        headers: {
          "x-api-key": rawKey,
          host: "asroute.netlify.app",
        },
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as { statusCode: number; body: string };
    assert.equal(nfVoicesRes.statusCode, 200);
    const nfVoicesJson = JSON.parse(nfVoicesRes.body) as {
      voices: Array<{ id: string; name: string; provider: string; language: string }>;
    };
    assert.ok(
      nfVoicesJson.voices.some(
        (v) =>
          v.id === "fish_bn_narrator_1" &&
          v.name === "Bangla Storyteller" &&
          v.provider === "fish-audio" &&
          v.language === "bn-BD"
      )
    );

    // 4) Netlify rewritten POST /v1/audio/speech returns binary MP3 (base64 encoded in Lambda response)
    const nfSpeechRes = (await netlifyHandler(
      {
        httpMethod: "POST",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/audio/speech",
        headers: {
          "content-type": "application/json",
          "x-api-key": rawKey,
          host: "asroute.netlify.app",
        },
        body: JSON.stringify({
          model: "s2.1-pro-free",
          input: "Fish Audio Netlify binary test",
          response_format: "mp3",
        }),
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as {
      statusCode: number;
      body: string;
      isBase64Encoded?: boolean;
      headers?: Record<string, string>;
    };
    assert.equal(nfSpeechRes.statusCode, 200);
    assert.equal(nfSpeechRes.isBase64Encoded, true);
    assert.equal(
      Buffer.from(nfSpeechRes.body, "base64").compare(fakeMp3),
      0
    );
    assert.equal(fishCalls[0]?.modelHeader, "s2.1-pro-free");

    // 5) Netlify rewritten POST /v1/tts with return_base64 returns { audio_base64, format }
    const nfTtsRes = (await netlifyHandler(
      {
        httpMethod: "POST",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/tts",
        headers: {
          "content-type": "application/json",
          "x-api-key": rawKey,
          host: "asroute.netlify.app",
        },
        body: JSON.stringify({
          provider: "fish-audio",
          model: "s2.1-pro-free",
          text: "Fish Audio JSON base64 test",
          output_format: "mp3",
          return_base64: true,
        }),
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as { statusCode: number; body: string };
    assert.equal(nfTtsRes.statusCode, 200);
    const nfTtsJson = JSON.parse(nfTtsRes.body) as {
      audio_base64: string;
      format: string;
      provider: string;
    };
    assert.equal(nfTtsJson.format, "mp3");
    assert.equal(nfTtsJson.provider, "fish-audio");
    assert.equal(
      Buffer.from(nfTtsJson.audio_base64, "base64").compare(fakeMp3),
      0
    );

    // 6) Unmatched /v1 route returns clean JSON 404
    const nf404 = (await netlifyHandler(
      {
        httpMethod: "GET",
        path: "/.netlify/functions/api",
        rawUrl: "https://asroute.netlify.app/v1/non-existent",
        headers: { host: "asroute.netlify.app" },
        queryStringParameters: {},
        isBase64Encoded: false,
      },
      {}
    )) as { statusCode: number; body: string };
    assert.equal(nf404.statusCode, 404);
    assert.deepEqual(JSON.parse(nf404.body), { error: "route not found" });
  } finally {
    globalThis.fetch = originalFetch;
    if (prevNetlifyEnv === undefined) delete process.env.NETLIFY;
    else process.env.NETLIFY = prevNetlifyEnv;
  }
});




