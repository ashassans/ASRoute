import crypto from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { and, asc, eq, sql } from "drizzle-orm";
import { db, ensureSchema } from "../db/index.ts";
import {
  combos,
  comboTiers,
  gatewayApiKeys,
  providerConnections,
  requestLogs,
} from "../db/schema.ts";
import {
  getConnectionPrefix,
  getProviderSpec,
  isAudioProvider,
  isModelKnownFree,
  isSearchProvider,
} from "../shared/catalog.ts";
import { UpstreamHttpError } from "./providers.ts";
import {
  publishRouteActivity,
  publishTelemetryUpdate,
  publishUserLog,
} from "./sse.ts";
import { validateOutboundUrlWithDns } from "./urlSafety.ts";
import {
  decryptConnectionAllKeys,
  parseAvailableModels,
} from "./utils/connections.ts";

export type TtsAudioFormat = "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";

export interface NormalizedTtsRequest {
  model: string;
  input: string;
  provider?: string;
  voice?: string;
  response_format?: TtsAudioFormat;
  speed?: number;
  instructions?: string;
}

export interface GatewayVoiceEntry {
  id: string;
  voice_id: string;
  name: string;
  provider: string;
  connection_id: string;
  connection_name: string;
  model: string;
  language?: string;
}

export interface TtsExecutionResult {
  audioBuffer: Buffer;
  contentType: string;
  format: TtsAudioFormat;
  resolvedProvider: string;
  resolvedModel: string;
  connectionName: string;
  voiceUsed: string;
  latencyMs: number;
  promptTokens: number;
  fallbackAttempts: Array<{
    tierId: string;
    provider: string;
    model: string;
    status: number;
    ok: boolean;
    latencyMs: number;
    reason?: string;
  }>;
}

const GEMINI_PREBUILT_VOICES = [
  "Kore",
  "Puck",
  "Charon",
  "Fenrir",
  "Zephyr",
  "Aoede",
  "Leda",
  "Orus",
  "Perseus",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
];

const OPENAI_TO_GEMINI_VOICE: Record<string, string> = {
  alloy: "Kore",
  echo: "Puck",
  fable: "Charon",
  onyx: "Fenrir",
  nova: "Zephyr",
  shimmer: "Aoede",
  coral: "Leda",
  sage: "Orus",
  ash: "Fenrir",
  ballad: "Charon",
  verse: "Puck",
};

export function resolveGeminiTtsVoice(voice?: string): string {
  const trimmed = (voice || "").trim();
  if (!trimmed) return "Kore";
  const lower = trimmed.toLowerCase();
  if (OPENAI_TO_GEMINI_VOICE[lower]) {
    return OPENAI_TO_GEMINI_VOICE[lower];
  }
  const exact = GEMINI_PREBUILT_VOICES.find((v) => v.toLowerCase() === lower);
  return exact || "Kore";
}

export function wrapPcm16LeAsWav(
  pcm: Buffer,
  sampleRate = 24000,
  channels = 1
): Buffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const AUDIO_FORMAT_MIME: Record<TtsAudioFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

function isTtsModelName(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes("tts") ||
    lower.includes("speech") ||
    lower.includes("playai") ||
    lower.includes("orpheus") ||
    lower.includes("kokoro") ||
    lower.startsWith("eleven_") ||
    lower.startsWith("aura-") ||
    lower.startsWith("sonic")
  );
}

function inferTtsProviderHint(requestedModel: string): string | null {
  const lower = requestedModel.trim().toLowerCase();
  if (!lower || lower === "auto") return null;
  if (lower.startsWith("eleven_")) return "elevenlabs";
  if (lower.startsWith("aura-")) return "deepgram";
  if (lower.startsWith("sonic")) return "cartesia";
  if (lower.startsWith("speech-")) return "fish-audio";
  if (lower.startsWith("gemini")) return "gemini";
  if (
    lower === "tts-1" ||
    lower === "tts-1-hd" ||
    lower === "gpt-4o-mini-tts" ||
    lower.startsWith("gpt-4o-mini-tts-")
  ) {
    return "openai";
  }
  if (lower.includes("playai") || lower.includes("orpheus")) return "groq";
  return null;
}

function isGenericOpenAiSpeechAlias(cleanModel: string): boolean {
  const lower = cleanModel.trim().toLowerCase();
  return (
    !lower ||
    lower === "auto" ||
    lower === "tts-1" ||
    lower === "tts-1-hd" ||
    lower === "gpt-4o-mini-tts"
  );
}

function resolveModelForConnection(
  conn: typeof providerConnections.$inferSelect,
  cleanModel: string,
  isAutoOrGeneric: boolean
): string {
  if (conn.provider === "gemini") {
    if (isAutoOrGeneric || isGenericOpenAiSpeechAlias(cleanModel)) {
      const avail = parseAvailableModels(conn.availableModels);
      const savedTts =
        (conn.defaultModel &&
          conn.defaultModel.toLowerCase().includes("tts") &&
          conn.defaultModel) ||
        avail.find((m) => m.toLowerCase().includes("tts"));
      return savedTts || "gemini-3.8-flash-lite-tts";
    }
    return cleanModel;
  }

  if (isAudioProvider(conn.provider)) {
    if (isAutoOrGeneric || isGenericOpenAiSpeechAlias(cleanModel)) {
      const spec = getProviderSpec(conn.provider);
      return (
        conn.defaultModel?.trim() ||
        parseAvailableModels(conn.availableModels)[0] ||
        spec.models[0]?.id ||
        cleanModel
      );
    }
    return cleanModel;
  }

  if (!isAutoOrGeneric && cleanModel) {
    return cleanModel;
  }

  const avail = parseAvailableModels(conn.availableModels);
  if (conn.defaultModel && isTtsModelName(conn.defaultModel)) {
    return conn.defaultModel;
  }
  const savedTts = avail.find(isTtsModelName);
  if (savedTts) return savedTts;

  if (conn.provider === "groq") return "playai-tts";
  if (conn.provider === "openai") return "gpt-4o-mini-tts";
  return "tts-1";
}

interface TtsCandidate {
  conn: typeof providerConnections.$inferSelect;
  model: string;
  tierId: string;
}

async function resolveTtsCandidates(
  userId: string,
  requestedModel: string,
  requestedProvider?: string
): Promise<{
  comboName: string | null;
  candidates: TtsCandidate[];
}> {
  await ensureSchema();
  const [userConns, userCombos] = await Promise.all([
    db
      .select()
      .from(providerConnections)
      .where(
        and(
          eq(providerConnections.userId, userId),
          eq(providerConnections.isActive, true)
        )
      ),
    db
      .select()
      .from(combos)
      .where(and(eq(combos.userId, userId), eq(combos.isActive, true))),
  ]);

  const llmConns = userConns.filter(
    (c) => !isSearchProvider(c.provider) && decryptConnectionAllKeys(c).length > 0
  );
  if (llmConns.length === 0) {
    return { comboName: null, candidates: [] };
  }

  const trimmed = requestedModel.trim() || "auto";
  const trimmedProvider = (requestedProvider || "").trim();
  const hasExplicitProvider =
    Boolean(trimmedProvider) && trimmedProvider.toLowerCase() !== "auto";

  if (hasExplicitProvider) {
    const providerLower = trimmedProvider.toLowerCase();
    const matchedProviderConns = llmConns.filter(
      (c) =>
        c.provider.toLowerCase() === providerLower ||
        getConnectionPrefix(c).toLowerCase() === providerLower ||
        c.id.toLowerCase() === providerLower ||
        c.name.trim().toLowerCase() === providerLower
    );
    if (matchedProviderConns.length === 0) {
      return { comboName: null, candidates: [] };
    }
    const slashIdx = trimmed.indexOf("/");
    let effectiveModel = trimmed;
    if (slashIdx > 0) {
      const prefix = trimmed.slice(0, slashIdx).toLowerCase();
      if (
        matchedProviderConns.some(
          (c) =>
            c.provider.toLowerCase() === prefix ||
            getConnectionPrefix(c).toLowerCase() === prefix
        )
      ) {
        effectiveModel = trimmed.slice(slashIdx + 1).trim() || "auto";
      }
    }
    const isAutoModel = effectiveModel.toLowerCase() === "auto";
    return {
      comboName: null,
      candidates: matchedProviderConns.map((conn) => ({
        conn,
        model: resolveModelForConnection(conn, effectiveModel, isAutoModel),
        tierId: `tts_${conn.id}`,
      })),
    };
  }

  const normalizedComboName = trimmed
    .replace(/^(as-router-combo|as-router|combo)\//i, "")
    .toLowerCase();

  const matchedCombo = userCombos.find(
    (c) =>
      c.id.toLowerCase() === trimmed.toLowerCase() ||
      c.name.trim().toLowerCase() === normalizedComboName
  );

  if (matchedCombo) {
    const tiers = await db
      .select()
      .from(comboTiers)
      .where(eq(comboTiers.comboId, matchedCombo.id))
      .orderBy(asc(comboTiers.priority));
    const connMap = new Map(llmConns.map((c) => [c.id, c]));
    const candidates: TtsCandidate[] = [];
    for (const tier of tiers) {
      const conn = connMap.get(tier.connectionId);
      if (!conn) continue;
      candidates.push({
        conn,
        model: resolveModelForConnection(conn, tier.upstreamModel, false),
        tierId: tier.id,
      });
    }
    if (candidates.length > 0) {
      return { comboName: matchedCombo.name, candidates };
    }
  }

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).toLowerCase();
    const rest = trimmed.slice(slashIdx + 1).trim();
    const matchingConns = llmConns.filter(
      (c) =>
        getConnectionPrefix(c).toLowerCase() === prefix ||
        c.provider.toLowerCase() === prefix
    );
    if (matchingConns.length > 0) {
      return {
        comboName: null,
        candidates: matchingConns.map((conn) => ({
          conn,
          model: resolveModelForConnection(conn, rest, rest.toLowerCase() === "auto"),
          tierId: `tts_${conn.id}`,
        })),
      };
    }
  }

  const isAuto = trimmed.toLowerCase() === "auto";
  const hintedProvider = isAuto ? null : inferTtsProviderHint(trimmed);

  // Rank connections cleanly:
  // 1. Exact model in availableModels/defaultModel
  // 2. Provider matches implicit model hint (or for auto: dedicated audio providers -> openai -> gemini -> groq -> custom)
  // 3. Connections that advertise TTS models
  const providerPriority: Record<string, number> = {
    elevenlabs: 1,
    openai: 2,
    gemini: 3,
    deepgram: 4,
    cartesia: 5,
    "fish-audio": 6,
    groq: 7,
    custom: 8,
    together: 9,
    fireworks: 10,
    openrouter: 11,
  };

  const ranked = [...llmConns].sort((a, b) => {
    const aModels = [
      ...(a.defaultModel ? [a.defaultModel] : []),
      ...parseAvailableModels(a.availableModels),
    ];
    const bModels = [
      ...(b.defaultModel ? [b.defaultModel] : []),
      ...parseAvailableModels(b.availableModels),
    ];

    if (!isAuto) {
      const aHas = aModels.includes(trimmed) ? 0 : 1;
      const bHas = bModels.includes(trimmed) ? 0 : 1;
      if (aHas !== bHas) return aHas - bHas;
    }

    if (hintedProvider) {
      const aHint = a.provider === hintedProvider ? 0 : 1;
      const bHint = b.provider === hintedProvider ? 0 : 1;
      if (aHint !== bHint) return aHint - bHint;
    }

    const aAudio = isAudioProvider(a.provider) ? 0 : 1;
    const bAudio = isAudioProvider(b.provider) ? 0 : 1;
    if (aAudio !== bAudio) return aAudio - bAudio;

    const aHasTts = aModels.some(isTtsModelName) ? 0 : 1;
    const bHasTts = bModels.some(isTtsModelName) ? 0 : 1;
    if (aHasTts !== bHasTts) return aHasTts - bHasTts;

    return (providerPriority[a.provider] ?? 99) - (providerPriority[b.provider] ?? 99);
  });

  // Exclude pure Anthropic connections when auto-routing because Anthropic has no native /audio/speech API
  const usable = ranked.filter(
    (c) =>
      !(
        isAuto &&
        (c.provider === "anthropic" ||
          c.provider === "deepseek" ||
          c.provider === "cerebras" ||
          c.provider === "perplexity")
      )
  );
  const finalConns = usable.length > 0 ? usable : ranked;

  return {
    comboName: null,
    candidates: finalConns.map((conn) => ({
      conn,
      model: resolveModelForConnection(conn, trimmed, isAuto),
      tierId: `tts_${conn.id}`,
    })),
  };
}

async function invokeGeminiTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  let resolvedBaseUrl: string | undefined;
  if (params.conn.baseUrl?.trim()) {
    const clean = params.conn.baseUrl
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/v1beta$/, "");
    if (clean !== "https://generativelanguage.googleapis.com") {
      try {
        resolvedBaseUrl = (
          await validateOutboundUrlWithDns(clean, "provider base URL")
        )
          .toString()
          .replace(/\/+$/, "");
      } catch (err) {
        throw new UpstreamHttpError(
          err instanceof Error ? err.message : "Invalid provider base URL.",
          400,
          false
        );
      }
    }
  }

  const ai = new GoogleGenAI({
    apiKey: params.apiKey,
    httpOptions: {
      timeout: 45000,
      ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  const voiceName = resolveGeminiTtsVoice(params.request.voice);
  const part: Record<string, unknown> = {
    text: params.request.input,
  };
  if (params.request.instructions?.trim()) {
    part.speechMetadata = { style: params.request.instructions.trim() };
  }

  const abortPromise = params.signal
    ? new Promise<never>((_, reject) => {
        if (params.signal?.aborted) {
          reject(new UpstreamHttpError("Request aborted.", 499, false));
          return;
        }
        params.signal?.addEventListener(
          "abort",
          () => reject(new UpstreamHttpError("Request aborted.", 499, false)),
          { once: true }
        );
      })
    : null;

  const generatePromise = ai.models.generateContent({
    model: params.model,
    contents: [{ role: "user", parts: [part] }] as unknown as string,
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    } as Record<string, unknown>,
  });

  const response = abortPromise
    ? await Promise.race([generatePromise, abortPromise])
    : await generatePromise;

  const parts = response.candidates?.[0]?.content?.parts || [];
  let base64Audio: string | undefined;
  let mimeType = "";
  for (const p of parts) {
    if (p.inlineData?.data) {
      base64Audio = p.inlineData.data;
      mimeType = p.inlineData.mimeType || "";
      break;
    }
  }

  if (!base64Audio) {
    throw new UpstreamHttpError(
      `Gemini TTS (${params.model}) returned no audio data.`,
      502,
      true
    );
  }

  const rawBuf = Buffer.from(base64Audio, "base64");
  const hasRiffHeader =
    rawBuf.length > 44 && rawBuf.subarray(0, 4).toString("ascii") === "RIFF";

  if (params.request.response_format === "pcm") {
    const pcmBuf = hasRiffHeader ? rawBuf.subarray(44) : rawBuf;
    return {
      audioBuffer: pcmBuf,
      contentType: "audio/pcm",
      format: "pcm",
      voiceUsed: voiceName,
    };
  }

  // Gemini unary generateContent normally returns complete WAV (audio/wav),
  // but wrap raw L16 PCM safely if RIFF header is missing.
  const wavBuf =
    hasRiffHeader || mimeType.includes("wav")
      ? rawBuf
      : wrapPcm16LeAsWav(rawBuf, 24000, 1);

  return {
    audioBuffer: wavBuf,
    contentType: "audio/wav",
    format: "wav",
    voiceUsed: voiceName,
  };
}

async function invokeOpenAiCompatibleTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  const spec = getProviderSpec(params.conn.provider);
  const base = (params.conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const endpoint = (
    await validateOutboundUrlWithDns(`${base}/audio/speech`, "provider base URL")
  ).toString();

  const format: TtsAudioFormat = params.request.response_format || "mp3";
  const voiceUsed =
    params.request.voice?.trim() ||
    (params.conn.provider === "groq" ? "Fritz-PlayAI" : "alloy");

  const payload: Record<string, unknown> = {
    model: params.model,
    input: params.request.input,
    voice: voiceUsed,
    response_format: format,
  };
  if (
    typeof params.request.speed === "number" &&
    Number.isFinite(params.request.speed)
  ) {
    payload.speed = Math.min(4.0, Math.max(0.25, params.request.speed));
  }
  if (params.request.instructions?.trim()) {
    payload.instructions = params.request.instructions.trim();
  }

  const upstreamRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    let msg = errText.slice(0, 500) || `Upstream HTTP ${upstreamRes.status}`;
    try {
      const parsed = JSON.parse(errText) as { error?: { message?: string } };
      if (parsed?.error?.message) msg = parsed.error.message;
    } catch {
      // keep raw snippet
    }
    const retryable =
      upstreamRes.status === 429 ||
      upstreamRes.status >= 500 ||
      upstreamRes.status === 404;
    throw new UpstreamHttpError(msg, upstreamRes.status, retryable);
  }

  const arrayBuffer = await upstreamRes.arrayBuffer();
  const audioBuffer = Buffer.from(arrayBuffer);
  if (audioBuffer.length === 0) {
    throw new UpstreamHttpError(
      `Upstream TTS (${params.model}) returned empty audio.`,
      502,
      true
    );
  }

  const headerMime = (upstreamRes.headers.get("content-type") || "")
    .split(";")[0]
    .trim();
  const contentType =
    headerMime && headerMime.startsWith("audio/")
      ? headerMime
      : AUDIO_FORMAT_MIME[format] || "audio/mpeg";

  return {
    audioBuffer,
    contentType,
    format,
    voiceUsed,
  };
}

const ELEVENLABS_VOICE_MAP: Record<string, string> = {
  alloy: "21m00Tcm4TlvDq8ikWAM", // Rachel
  echo: "pNInz6obpgDQGcFmaJgB", // Adam
  fable: "ErXwobaYiN019PkySvjV", // Antoni
  onyx: "VR6AewLTigWG4xSOukaG", // Arnold
  nova: "EXAVITQu4vr4xnSDxMaL", // Bella
  shimmer: "MF3mGyEYCl7XYWbV9V6O", // Elli
  kore: "21m00Tcm4TlvDq8ikWAM",
};

async function invokeElevenLabsTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  const spec = getProviderSpec(params.conn.provider);
  const base = (params.conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const requestedVoice = (params.request.voice || "").trim();
  const voiceId =
    ELEVENLABS_VOICE_MAP[requestedVoice.toLowerCase()] ||
    requestedVoice ||
    "21m00Tcm4TlvDq8ikWAM";

  const format: TtsAudioFormat =
    params.request.response_format === "pcm"
      ? "pcm"
      : params.request.response_format === "opus"
        ? "opus"
        : "mp3";
  const outputFormatParam =
    format === "pcm"
      ? "pcm_24000"
      : format === "opus"
        ? "opus_48000_64"
        : "mp3_44100_128";

  const endpoint = (
    await validateOutboundUrlWithDns(
      `${base}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormatParam}`,
      "provider base URL"
    )
  ).toString();

  const upstreamRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "xi-api-key": params.apiKey,
    },
    body: JSON.stringify({
      text: params.request.input,
      model_id: params.model || "eleven_flash_v2_5",
    }),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    throw new UpstreamHttpError(
      errText.slice(0, 400) || `ElevenLabs HTTP ${upstreamRes.status}`,
      upstreamRes.status,
      upstreamRes.status === 429 || upstreamRes.status >= 500
    );
  }

  const audioBuffer = Buffer.from(await upstreamRes.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new UpstreamHttpError("ElevenLabs returned empty audio.", 502, true);
  }
  return {
    audioBuffer,
    contentType: AUDIO_FORMAT_MIME[format] || "audio/mpeg",
    format,
    voiceUsed: voiceId,
  };
}

async function invokeDeepgramTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  const spec = getProviderSpec(params.conn.provider);
  const base = (params.conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const requestedVoice = (params.request.voice || "").trim();
  const auraModel = requestedVoice.startsWith("aura-")
    ? requestedVoice
    : params.model || "aura-2-thalia-en";

  const format: TtsAudioFormat =
    params.request.response_format === "wav"
      ? "wav"
      : params.request.response_format === "pcm"
        ? "pcm"
        : "mp3";
  const encoding = format === "pcm" ? "linear16" : format === "wav" ? "linear16" : "mp3";
  const query =
    format === "wav"
      ? `model=${encodeURIComponent(auraModel)}&encoding=linear16&container=wav`
      : `model=${encodeURIComponent(auraModel)}&encoding=${encoding}`;

  const endpoint = (
    await validateOutboundUrlWithDns(`${base}/speak?${query}`, "provider base URL")
  ).toString();

  const upstreamRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Token ${params.apiKey}`,
    },
    body: JSON.stringify({ text: params.request.input }),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    throw new UpstreamHttpError(
      errText.slice(0, 400) || `Deepgram HTTP ${upstreamRes.status}`,
      upstreamRes.status,
      upstreamRes.status === 429 || upstreamRes.status >= 500
    );
  }

  const audioBuffer = Buffer.from(await upstreamRes.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new UpstreamHttpError("Deepgram returned empty audio.", 502, true);
  }
  return {
    audioBuffer,
    contentType: AUDIO_FORMAT_MIME[format] || "audio/mpeg",
    format,
    voiceUsed: auraModel,
  };
}

async function invokeCartesiaTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  const spec = getProviderSpec(params.conn.provider);
  const base = (params.conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const requestedVoice = (params.request.voice || "").trim();
  const isUuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(requestedVoice);
  const voiceId = isUuidLike
    ? requestedVoice
    : "a0e99841-438c-4a64-b679-ae501e7d6091";

  const format: TtsAudioFormat =
    params.request.response_format === "wav"
      ? "wav"
      : params.request.response_format === "pcm"
        ? "pcm"
        : "mp3";

  const outputFormat =
    format === "wav"
      ? { container: "wav", encoding: "pcm_s16le", sample_rate: 24000 }
      : format === "pcm"
        ? { container: "raw", encoding: "pcm_s16le", sample_rate: 24000 }
        : { container: "mp3", bit_rate: 128000, sample_rate: 44100 };

  const endpoint = (
    await validateOutboundUrlWithDns(`${base}/tts/bytes`, "provider base URL")
  ).toString();

  const upstreamRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": params.apiKey,
      "Cartesia-Version": "2024-06-10",
    },
    body: JSON.stringify({
      model_id: params.model || "sonic-2",
      transcript: params.request.input,
      voice: { mode: "id", id: voiceId },
      output_format: outputFormat,
    }),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    throw new UpstreamHttpError(
      errText.slice(0, 400) || `Cartesia HTTP ${upstreamRes.status}`,
      upstreamRes.status,
      upstreamRes.status === 429 || upstreamRes.status >= 500
    );
  }

  const audioBuffer = Buffer.from(await upstreamRes.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new UpstreamHttpError("Cartesia returned empty audio.", 502, true);
  }
  return {
    audioBuffer,
    contentType: AUDIO_FORMAT_MIME[format] || "audio/mpeg",
    format,
    voiceUsed: voiceId,
  };
}

async function invokeFishAudioTts(params: {
  conn: typeof providerConnections.$inferSelect;
  apiKey: string;
  model: string;
  request: NormalizedTtsRequest;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; contentType: string; format: TtsAudioFormat; voiceUsed: string }> {
  const spec = getProviderSpec(params.conn.provider);
  const base = (params.conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
  const format: TtsAudioFormat =
    params.request.response_format === "wav"
      ? "wav"
      : params.request.response_format === "pcm"
        ? "pcm"
        : "mp3";

  const endpoint = (
    await validateOutboundUrlWithDns(`${base}/v1/tts`, "provider base URL")
  ).toString();

  const requestedVoice = (params.request.voice || "").trim();
  const payload: Record<string, unknown> = {
    text: params.request.input,
    format,
  };
  if (requestedVoice && !OPENAI_TO_GEMINI_VOICE[requestedVoice.toLowerCase()]) {
    payload.reference_id = requestedVoice;
  }

  const upstreamRes = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${params.apiKey}`,
      model: params.model || "speech-1.6",
    },
    body: JSON.stringify(payload),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(45000)])
      : AbortSignal.timeout(45000),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    throw new UpstreamHttpError(
      errText.slice(0, 400) || `Fish Audio HTTP ${upstreamRes.status}`,
      upstreamRes.status,
      upstreamRes.status === 429 || upstreamRes.status >= 500
    );
  }

  const audioBuffer = Buffer.from(await upstreamRes.arrayBuffer());
  if (audioBuffer.length === 0) {
    throw new UpstreamHttpError("Fish Audio returned empty audio.", 502, true);
  }
  return {
    audioBuffer,
    contentType: AUDIO_FORMAT_MIME[format] || "audio/mpeg",
    format,
    voiceUsed: requestedVoice || "default",
  };
}

export async function executeGatewaySpeech(params: {
  userId: string;
  apiKeyId: string | null;
  apiKeyPrefix: string;
  request: NormalizedTtsRequest;
  freeOnly?: boolean;
  signal?: AbortSignal;
}): Promise<TtsExecutionResult> {
  const startedAt = Date.now();
  const { comboName, candidates: rawCandidates } = await resolveTtsCandidates(
    params.userId,
    params.request.model,
    params.request.provider
  );

  const candidates = params.freeOnly
    ? rawCandidates.filter((c) => isModelKnownFree(c.conn.provider, c.model))
    : rawCandidates;

  if (candidates.length === 0) {
    const providerHint = params.request.provider?.trim();
    throw new UpstreamHttpError(
      params.freeOnly && rawCandidates.length > 0
        ? `No free-tier TTS models matched for "${params.request.model}" (this API key is restricted to free models).`
        : providerHint && providerHint.toLowerCase() !== "auto"
          ? `No active TTS-compatible provider connection found matching provider "${providerHint}".`
          : `No active TTS-compatible provider connection found for "${params.request.model}". Connect an Audio Provider (ElevenLabs, Deepgram, Cartesia, Fish Audio) or OpenAI/Gemini/Groq first.`,
      params.freeOnly && rawCandidates.length > 0 ? 403 : 404,
      false
    );
  }

  const hops: TtsExecutionResult["fallbackAttempts"] = [];
  let lastError: unknown;
  const promptTokens = Math.max(1, Math.ceil(params.request.input.length / 4));

  for (const candidate of candidates) {
    if (params.signal?.aborted) break;
    const keys = decryptConnectionAllKeys(candidate.conn);
    if (keys.length === 0) continue;

    for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
      if (params.signal?.aborted) break;
      const apiKey = keys[keyIdx];
      const hopStart = Date.now();
      const requestId = `tts_${crypto.randomBytes(6).toString("hex")}`;

      publishRouteActivity(params.userId, {
        requestId,
        phase: "start",
        provider: candidate.conn.provider,
        model: candidate.model,
        connectionId: candidate.conn.id,
        connectionName: candidate.conn.name,
        requestedModel: params.request.model,
        timestamp: new Date().toISOString(),
      });

      try {
        const res =
          candidate.conn.provider === "gemini"
            ? await invokeGeminiTts({
                conn: candidate.conn,
                apiKey,
                model: candidate.model,
                request: params.request,
                signal: params.signal,
              })
            : candidate.conn.provider === "elevenlabs"
              ? await invokeElevenLabsTts({
                  conn: candidate.conn,
                  apiKey,
                  model: candidate.model,
                  request: params.request,
                  signal: params.signal,
                })
              : candidate.conn.provider === "deepgram"
                ? await invokeDeepgramTts({
                    conn: candidate.conn,
                    apiKey,
                    model: candidate.model,
                    request: params.request,
                    signal: params.signal,
                  })
                : candidate.conn.provider === "cartesia"
                  ? await invokeCartesiaTts({
                      conn: candidate.conn,
                      apiKey,
                      model: candidate.model,
                      request: params.request,
                      signal: params.signal,
                    })
                  : candidate.conn.provider === "fish-audio"
                    ? await invokeFishAudioTts({
                        conn: candidate.conn,
                        apiKey,
                        model: candidate.model,
                        request: params.request,
                        signal: params.signal,
                      })
                    : await invokeOpenAiCompatibleTts({
                        conn: candidate.conn,
                        apiKey,
                        model: candidate.model,
                        request: params.request,
                        signal: params.signal,
                      });

        const hopLatency = Date.now() - hopStart;
        const totalLatency = Date.now() - startedAt;

        publishRouteActivity(params.userId, {
          requestId,
          phase: "end",
          provider: candidate.conn.provider,
          model: candidate.model,
          connectionId: candidate.conn.id,
          connectionName: candidate.conn.name,
          requestedModel: params.request.model,
          outcome: "success",
          timestamp: new Date().toISOString(),
        });

        hops.push({
          tierId: candidate.tierId,
          provider: candidate.conn.provider,
          model: candidate.model,
          status: 200,
          ok: true,
          latencyMs: hopLatency,
        });

        await recordTtsLog({
          userId: params.userId,
          apiKeyId: params.apiKeyId,
          apiKeyPrefix: params.apiKeyPrefix,
          comboName,
          requestedModel: params.request.model,
          resolvedProvider: candidate.conn.provider,
          resolvedModel: candidate.model,
          connectionId: candidate.conn.id,
          connectionName: candidate.conn.name,
          statusCode: 200,
          outcome: hops.length > 1 ? "fallback_success" : "success",
          hops,
          promptTokens,
          latencyMs: totalLatency,
          errorMessage: null,
        });

        return {
          audioBuffer: res.audioBuffer,
          contentType: res.contentType,
          format: res.format,
          resolvedProvider: candidate.conn.provider,
          resolvedModel: candidate.model,
          connectionName: candidate.conn.name,
          voiceUsed: res.voiceUsed,
          latencyMs: totalLatency,
          promptTokens,
          fallbackAttempts: hops,
        };
      } catch (err) {
        const hopLatency = Date.now() - hopStart;
        const status =
          err instanceof UpstreamHttpError ? err.statusCode : 502;
        const reason =
          err instanceof Error ? err.message : "Upstream TTS failure";
        lastError = err;

        publishRouteActivity(params.userId, {
          requestId,
          phase: "end",
          provider: candidate.conn.provider,
          model: candidate.model,
          connectionId: candidate.conn.id,
          connectionName: candidate.conn.name,
          requestedModel: params.request.model,
          outcome: "error",
          timestamp: new Date().toISOString(),
        });

        hops.push({
          tierId: candidate.tierId,
          provider: candidate.conn.provider,
          model: candidate.model,
          status,
          ok: false,
          latencyMs: hopLatency,
          reason,
        });

        // Rotate pooled key only for quota/auth errors; move to next candidate otherwise
        if (status !== 429 && status !== 401 && status !== 403) {
          break;
        }
      }
    }
  }

  const finalStatus =
    lastError instanceof UpstreamHttpError ? lastError.statusCode : 502;
  const finalMessage =
    lastError instanceof Error
      ? lastError.message
      : "All TTS providers failed to synthesize speech.";

  await recordTtsLog({
    userId: params.userId,
    apiKeyId: params.apiKeyId,
    apiKeyPrefix: params.apiKeyPrefix,
    comboName,
    requestedModel: params.request.model,
    resolvedProvider: candidates[0]?.conn.provider || "none",
    resolvedModel: candidates[0]?.model || params.request.model,
    connectionId: candidates[0]?.conn.id || null,
    connectionName: candidates[0]?.conn.name || null,
    statusCode: finalStatus,
    outcome: finalStatus === 429 ? "rate_limited" : "error",
    hops,
    promptTokens,
    latencyMs: Date.now() - startedAt,
    errorMessage: finalMessage,
  });

  throw new UpstreamHttpError(finalMessage, finalStatus, false);
}

async function recordTtsLog(params: {
  userId: string;
  apiKeyId: string | null;
  apiKeyPrefix: string;
  comboName: string | null;
  requestedModel: string;
  resolvedProvider: string;
  resolvedModel: string;
  connectionId: string | null;
  connectionName: string | null;
  statusCode: number;
  outcome: string;
  hops: TtsExecutionResult["fallbackAttempts"];
  promptTokens: number;
  latencyMs: number;
  errorMessage: string | null;
}) {
  const logId = `log_${crypto.randomBytes(8).toString("hex")}`;
  const serializedHops = JSON.stringify(params.hops);
  const now = new Date();

  try {
    await db.insert(requestLogs).values({
      id: logId,
      userId: params.userId,
      apiKeyId: params.apiKeyId,
      apiKeyPrefix: params.apiKeyPrefix,
      comboName: params.comboName,
      requestedModel: params.requestedModel,
      resolvedProvider: params.resolvedProvider,
      resolvedModel: params.resolvedModel,
      connectionName: params.connectionName,
      statusCode: params.statusCode,
      outcome: params.outcome,
      fallbackAttempts: serializedHops,
      promptTokens: params.promptTokens,
      completionTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: params.latencyMs,
      compressed: false,
      detectedIntent: "tts",
      errorMessage: params.errorMessage,
      createdAt: now,
    });

    publishUserLog(params.userId, {
      id: logId,
      userId: params.userId,
      apiKeyId: params.apiKeyId,
      apiKeyPrefix: params.apiKeyPrefix,
      comboName: params.comboName,
      requestedModel: params.requestedModel,
      resolvedProvider: params.resolvedProvider,
      resolvedModel: params.resolvedModel,
      connectionName: params.connectionName,
      statusCode: params.statusCode,
      outcome: params.outcome,
      fallbackAttempts: serializedHops,
      promptTokens: params.promptTokens,
      completionTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: params.latencyMs,
      compressed: false,
      detectedIntent: "tts",
      errorMessage: params.errorMessage,
      createdAt: now.toISOString(),
    });

    if (params.apiKeyId) {
      await db
        .update(gatewayApiKeys)
        .set({
          totalRequests: sql`${gatewayApiKeys.totalRequests} + 1`,
          usedTokensToday: sql`${gatewayApiKeys.usedTokensToday} + ${params.promptTokens}`,
          lastUsedAt: now,
        })
        .where(eq(gatewayApiKeys.id, params.apiKeyId));

      publishTelemetryUpdate(params.userId, {
        keyIncrement: {
          keyId: params.apiKeyId,
          requests: 1,
          tokens: params.promptTokens,
          costUsd: 0,
          lastUsedAt: now.toISOString(),
        },
      });
    }

    if (params.connectionId && params.statusCode === 200) {
      await db
        .update(providerConnections)
        .set({
          usedRequestsToday: sql`${providerConnections.usedRequestsToday} + 1`,
          usedTokensToday: sql`${providerConnections.usedTokensToday} + ${params.promptTokens}`,
          lastLatencyMs: params.latencyMs,
          lastError: null,
        })
        .where(eq(providerConnections.id, params.connectionId));
    }
  } catch {
    // Non-fatal telemetry failure
  }
}

const OPENAI_VOICES = [
  "alloy",
  "echo",
  "fable",
  "onyx",
  "nova",
  "shimmer",
  "coral",
  "sage",
  "ash",
  "ballad",
  "verse",
];

const GROQ_PLAYAI_VOICES = [
  "Fritz-PlayAI",
  "Arista-PlayAI",
  "Atlas-PlayAI",
  "Basil-PlayAI",
  "Briggs-PlayAI",
  "Calum-PlayAI",
  "Celeste-PlayAI",
  "Cheyenne-PlayAI",
  "Chip-PlayAI",
  "Cillian-PlayAI",
  "Deedee-PlayAI",
  "Gail-PlayAI",
  "Indigo-PlayAI",
  "Mason-PlayAI",
  "Mikail-PlayAI",
  "Mitch-PlayAI",
  "Quinn-PlayAI",
  "Thunder-PlayAI",
];

const DEEPGRAM_VOICES = [
  "aura-2-thalia-en",
  "aura-2-andromeda-en",
  "aura-2-apollo-en",
  "aura-2-aries-en",
  "aura-2-asteria-en",
  "aura-2-athena-en",
  "aura-2-aurora-en",
  "aura-2-draco-en",
  "aura-2-hera-en",
  "aura-2-hermes-en",
  "aura-2-hyperion-en",
  "aura-2-luna-en",
  "aura-2-orion-en",
  "aura-2-zeus-en",
];

const ELEVENLABS_DEFAULT_VOICES: Array<{
  id: string;
  name: string;
  language?: string;
}> = [
  { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel" },
  { id: "EXAVITQu4vr4xnSDxMaL", name: "Bella" },
  { id: "pNInz6obpgDQGcFmaJgB", name: "Adam" },
  { id: "ErXwobaYiN019PkySvjV", name: "Antoni" },
  { id: "VR6AewLTigWG4xSOukaG", name: "Arnold" },
  { id: "MF3mGyEYCl7XYWbV9V6O", name: "Elli" },
  { id: "TxGEqnHWrfWFTfGW9XjX", name: "Josh" },
  { id: "onwK4e9ZLuTAKqWW03F9", name: "Daniel" },
];

const CARTESIA_DEFAULT_VOICES: Array<{
  id: string;
  name: string;
  language?: string;
}> = [
  { id: "a0e99841-438c-4a64-b679-ae501e7d6091", name: "Barbershop Man" },
  { id: "79a125e8-cd45-4c13-8a67-188112f4dd22", name: "British Lady" },
  { id: "694f9389-aac1-45b6-b726-9d9369183238", name: "Reflective Woman" },
  { id: "b7d50908-b17c-442d-ad8d-810c63997ed9", name: "California Girl" },
];

const FISH_DEFAULT_VOICES: Array<{ id: string; name: string }> = [
  { id: "default", name: "Default Reference Voice" },
];

const TTS_CAPABLE_NON_AUDIO_PROVIDERS = new Set([
  "openai",
  "gemini",
  "groq",
  "custom",
]);

export function isTtsCapableProvider(providerId: string): boolean {
  return (
    isAudioProvider(providerId) ||
    TTS_CAPABLE_NON_AUDIO_PROVIDERS.has(providerId.toLowerCase())
  );
}

async function fetchLiveElevenLabsVoices(
  conn: typeof providerConnections.$inferSelect,
  apiKey: string
): Promise<Array<{ id: string; name: string; language?: string }> | null> {
  try {
    const spec = getProviderSpec(conn.provider);
    const base = (conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
    const url = (
      await validateOutboundUrlWithDns(`${base}/voices`, "provider base URL")
    ).toString();
    const res = await fetch(url, {
      method: "GET",
      headers: { "xi-api-key": apiKey },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      voices?: Array<{ voice_id?: string; name?: string; labels?: Record<string, string> }>;
    };
    if (!Array.isArray(data?.voices) || data.voices.length === 0) return null;
    return data.voices
      .filter((v) => typeof v.voice_id === "string" && v.voice_id.trim())
      .slice(0, 50)
      .map((v) => ({
        id: String(v.voice_id).trim(),
        name: (typeof v.name === "string" && v.name.trim()) || String(v.voice_id),
        language: v.labels?.language || undefined,
      }));
  } catch {
    return null;
  }
}

async function fetchLiveCartesiaVoices(
  conn: typeof providerConnections.$inferSelect,
  apiKey: string
): Promise<Array<{ id: string; name: string; language?: string }> | null> {
  try {
    const spec = getProviderSpec(conn.provider);
    const base = (conn.baseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
    const url = (
      await validateOutboundUrlWithDns(`${base}/voices`, "provider base URL")
    ).toString();
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "X-API-Key": apiKey,
        "Cartesia-Version": "2024-06-10",
      },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as
      | Array<{ id?: string; name?: string; language?: string }>
      | { data?: Array<{ id?: string; name?: string; language?: string }> };
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : null;
    if (!list || list.length === 0) return null;
    return list
      .filter((v) => typeof v.id === "string" && v.id.trim())
      .slice(0, 50)
      .map((v) => ({
        id: String(v.id).trim(),
        name: (typeof v.name === "string" && v.name.trim()) || String(v.id),
        language: typeof v.language === "string" ? v.language : undefined,
      }));
  } catch {
    return null;
  }
}

export async function listGatewayVoices(params: {
  userId: string;
  provider?: string;
  freeOnly?: boolean;
}): Promise<GatewayVoiceEntry[]> {
  await ensureSchema();
  const userConns = await db
    .select()
    .from(providerConnections)
    .where(
      and(
        eq(providerConnections.userId, params.userId),
        eq(providerConnections.isActive, true)
      )
    );

  const filterLower = (params.provider || "").trim().toLowerCase();
  const hasFilter = Boolean(filterLower) && filterLower !== "auto";

  const ttsConns = userConns.filter((c) => {
    if (!isTtsCapableProvider(c.provider)) return false;
    if (decryptConnectionAllKeys(c).length === 0) return false;
    if (hasFilter) {
      return (
        c.provider.toLowerCase() === filterLower ||
        getConnectionPrefix(c).toLowerCase() === filterLower ||
        c.id.toLowerCase() === filterLower ||
        c.name.trim().toLowerCase() === filterLower
      );
    }
    return true;
  });

  const results: GatewayVoiceEntry[] = [];
  for (const conn of ttsConns) {
    const resolvedModel = resolveModelForConnection(conn, "auto", true);
    if (params.freeOnly && !isModelKnownFree(conn.provider, resolvedModel)) {
      continue;
    }

    const prefix = getConnectionPrefix(conn);
    const keys = decryptConnectionAllKeys(conn);
    const firstKey = keys[0] || "";

    if (conn.provider === "elevenlabs") {
      const live = firstKey
        ? await fetchLiveElevenLabsVoices(conn, firstKey)
        : null;
      const list = live || ELEVENLABS_DEFAULT_VOICES;
      for (const v of list) {
        results.push({
          id: v.id,
          voice_id: v.id,
          name: v.name,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
          ...(v.language ? { language: v.language } : {}),
        });
      }
      continue;
    }

    if (conn.provider === "cartesia") {
      const live = firstKey
        ? await fetchLiveCartesiaVoices(conn, firstKey)
        : null;
      const list = live || CARTESIA_DEFAULT_VOICES;
      for (const v of list) {
        results.push({
          id: v.id,
          voice_id: v.id,
          name: v.name,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
          ...(v.language ? { language: v.language } : {}),
        });
      }
      continue;
    }

    if (conn.provider === "deepgram") {
      for (const v of DEEPGRAM_VOICES) {
        results.push({
          id: v,
          voice_id: v,
          name: v,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
          language: "en",
        });
      }
      continue;
    }

    if (conn.provider === "fish-audio") {
      for (const v of FISH_DEFAULT_VOICES) {
        results.push({
          id: v.id,
          voice_id: v.id,
          name: v.name,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
        });
      }
      continue;
    }

    if (conn.provider === "gemini") {
      for (const v of GEMINI_PREBUILT_VOICES) {
        results.push({
          id: v,
          voice_id: v,
          name: v,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
        });
      }
      continue;
    }

    if (conn.provider === "groq") {
      for (const v of GROQ_PLAYAI_VOICES) {
        results.push({
          id: v,
          voice_id: v,
          name: v,
          provider: prefix,
          connection_id: conn.id,
          connection_name: conn.name,
          model: resolvedModel,
        });
      }
      continue;
    }

    // openai / custom OpenAI-compatible TTS
    for (const v of OPENAI_VOICES) {
      results.push({
        id: v,
        voice_id: v,
        name: v,
        provider: prefix,
        connection_id: conn.id,
        connection_name: conn.name,
        model: resolvedModel,
      });
    }
  }

  return results;
}

