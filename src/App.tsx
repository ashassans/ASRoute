import React, { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Globe,
  Home,
  KeyRound,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Plug,
  Plus,
  Search,
  Server,
  Settings,
  Terminal,
  Volume2,
  X,
} from "lucide-react";
import {
  AUDIO_PROVIDER_PRESETS,
  isAudioProvider,
  isNonLlmProvider,
  isSearchProvider,
  LLM_PROVIDER_PRESETS,
  SEARCH_PROVIDER_PRESETS,
} from "./shared/catalog.ts";
import { AccountSettingsModal } from "./components/AccountSettingsModal.tsx";
import { ApiKeysView } from "./components/ApiKeysView.tsx";
import { AuthGate } from "./components/AuthGate.tsx";
import { CombosView } from "./components/CombosView.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { LandingPage } from "./components/LandingPage.tsx";
import { LogsView } from "./components/LogsView.tsx";
import { ModelsView } from "./components/ModelsView.tsx";
import { OverviewView } from "./components/OverviewView.tsx";
import { PlaygroundView } from "./components/PlaygroundView.tsx";
import { ProvidersView } from "./components/ProvidersView.tsx";
import { SearchView } from "./components/SearchView.tsx";
import { ThemeToggle } from "./components/ThemeToggle.tsx";
import { authClient } from "./lib/auth-client.ts";
import { useFocusTrap } from "./lib/useFocusTrap.ts";
import type {
  BootstrapPayload,
  Combo,
  GatewayApiKey,
  LiveRouteActivity,
  LiveSyncPayload,
  ModelHealthEntry,
  ProviderConnection,
  RequestLog,
  StreamSyncMode,
  WildcardRoute,
} from "./types/gateway.ts";

type NavTab =
  | "overview"
  | "provider-list"
  | "provider-connected"
  | "models"
  | "combos"
  | "keys"
  | "search"
  | "search-providers"
  | "audio-providers"
  | "logs"
  | "playground";

const NAV_ITEMS: Array<{
  id: NavTab;
  label: string;
  icon: React.ComponentType<{ className?: string; style?: React.CSSProperties }>;
  accent: string;
  group: string;
}> = [
  { id: "overview", label: "Overview", icon: LayoutDashboard, accent: "#6366F1", group: "Core" },
  { id: "provider-list", label: "Provider List", icon: Plug, accent: "#0284C7", group: "Routing & Keys" },
  { id: "provider-connected", label: "Provider Connected", icon: Server, accent: "#059669", group: "Routing & Keys" },
  { id: "models", label: "Models", icon: Cpu, accent: "#9333EA", group: "Routing & Keys" },
  { id: "combos", label: "Combos", icon: Layers, accent: "#DB2777", group: "Routing & Keys" },
  { id: "keys", label: "API Keys", icon: KeyRound, accent: "#D97706", group: "Routing & Keys" },
  { id: "search", label: "Search", icon: Search, accent: "#0891B2", group: "Search & Audio" },
  { id: "search-providers", label: "Search Providers", icon: Globe, accent: "#0D9488", group: "Search & Audio" },
  { id: "audio-providers", label: "Audio Providers", icon: Volume2, accent: "#EC4899", group: "Search & Audio" },
  { id: "logs", label: "Live Logs", icon: Activity, accent: "#EA580C", group: "Tools & Logs" },
  { id: "playground", label: "Playground", icon: Terminal, accent: "#2563EB", group: "Tools & Logs" },
];

const VALID_TABS = new Set<NavTab>([
  "overview",
  "provider-list",
  "provider-connected",
  "models",
  "combos",
  "keys",
  "search",
  "search-providers",
  "audio-providers",
  "logs",
  "playground",
]);

function parseRoute(pathname: string): {
  area: "home" | "login" | "signup" | "dashboard";
  tab: NavTab;
} {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/login") return { area: "login", tab: "overview" };
  if (clean === "/signup") return { area: "signup", tab: "overview" };
  if (clean === "/dashboard") return { area: "dashboard", tab: "overview" };
  if (clean.startsWith("/dashboard/")) {
    const rawSeg = clean.slice("/dashboard/".length).split("/")[0];
    if (rawSeg === "providers") {
      return { area: "dashboard", tab: "provider-connected" };
    }
    const seg = rawSeg as NavTab;
    return {
      area: "dashboard",
      tab: VALID_TABS.has(seg) ? seg : "overview",
    };
  }
  return { area: "home", tab: "overview" };
}

const AUTH_HINT_STORAGE_KEY = "asrouter_auth_hint";

function readAuthHint(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(AUTH_HINT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeAuthHint(authenticated: boolean) {
  if (typeof window === "undefined") return;
  try {
    if (authenticated) {
      window.localStorage.setItem(AUTH_HINT_STORAGE_KEY, "1");
    } else {
      window.localStorage.removeItem(AUTH_HINT_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export default function App() {
  const { data: session, isPending: sessionLoading, refetch } =
    authClient.useSession();
  const [initialSessionChecked, setInitialSessionChecked] = useState(false);
  const [hasAuthHint, setHasAuthHint] = useState<boolean>(() => readAuthHint());

  useEffect(() => {
    if (!sessionLoading) {
      setInitialSessionChecked(true);
    }
  }, [sessionLoading]);

  useEffect(() => {
    if (session?.user?.id) {
      writeAuthHint(true);
      setHasAuthHint(true);
    } else if (!sessionLoading) {
      writeAuthHint(false);
      setHasAuthHint(false);
    }
  }, [session?.user?.id, sessionLoading]);

  const initialRoute =
    typeof window !== "undefined"
      ? parseRoute(window.location.pathname)
      : { area: "home" as const, tab: "overview" as NavTab };

  const [routeArea, setRouteArea] = useState<
    "home" | "login" | "signup" | "dashboard"
  >(initialRoute.area);
  const [activeTab, setActiveTab] = useState<NavTab>(initialRoute.tab);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [playgroundLaunch, setPlaygroundLaunch] = useState<{
    model?: string;
    prompt?: string;
    nonce: number;
  } | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const [workspace, setWorkspace] = useState<BootstrapPayload | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [loadingMoreLogs, setLoadingMoreLogs] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [streamPaused, setStreamPaused] = useState(false);
  const [streamMode, setStreamMode] = useState<StreamSyncMode>("reconnecting");
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [activeRoutes, setActiveRoutes] = useState<LiveRouteActivity[]>([]);
  const [openCreateKeyCounter, setOpenCreateKeyCounter] = useState(0);
  const [copiedBaseUrl, setCopiedBaseUrl] = useState(false);
  const [toast, setToast] = useState<{
    message: string;
    tone: "success" | "error";
  } | null>(null);

  useFocusTrap(mobileDrawerRef, mobileMenuOpen);

  const navigateTo = useCallback((path: string, replace = false) => {
    const parsed = parseRoute(path);
    setRouteArea(parsed.area);
    setActiveTab(parsed.tab);
    if (typeof window !== "undefined") {
      if (replace) {
        window.history.replaceState(null, "", path);
      } else if (window.location.pathname !== path) {
        window.history.pushState(null, "", path);
      }
    }
  }, []);

  const navigateTab = useCallback(
    (tab: NavTab) => {
      const target = tab === "overview" ? "/dashboard" : `/dashboard/${tab}`;
      navigateTo(target);
    },
    [navigateTo]
  );

  useEffect(() => {
    const onPopState = () => {
      const parsed = parseRoute(window.location.pathname);
      setRouteArea(parsed.area);
      setActiveTab(parsed.tab);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const openPlaygroundWith = useCallback(
    (opts: { model?: string; prompt?: string }) => {
      setPlaygroundLaunch({
        model: opts.model,
        prompt: opts.prompt,
        nonce: Date.now(),
      });
      navigateTab("playground");
    },
    [navigateTab]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (session?.user && routeArea === "dashboard") {
          e.preventDefault();
          setCommandPaletteOpen((v) => !v);
        }
        return;
      }
      if (e.key === "Escape") {
        if (commandPaletteOpen) setCommandPaletteOpen(false);
        if (mobileMenuOpen) setMobileMenuOpen(false);
        if (settingsOpen) setSettingsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [commandPaletteOpen, mobileMenuOpen, settingsOpen, session?.user, routeArea]);

  useEffect(() => {
    if (sessionLoading) return;
    if (!session?.user && routeArea === "dashboard") {
      navigateTo("/login", true);
    } else if (
      session?.user &&
      (routeArea === "login" || routeArea === "signup")
    ) {
      navigateTo("/dashboard", true);
    }
  }, [sessionLoading, session?.user, routeArea, navigateTo]);

  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback(
    (message: string, tone: "success" | "error" = "success") => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      setToast({ message, tone });
      toastTimerRef.current = window.setTimeout(() => {
        setToast((prev) => (prev?.message === message ? null : prev));
        toastTimerRef.current = null;
      }, 3600);
    },
    []
  );

  const lastBootstrapAtRef = useRef(0);
  const bootstrapStartedRef = useRef(false);
  const latestLogCreatedAtRef = useRef<string | null>(null);
  const liveSyncInFlightRef = useRef(false);
  const sessionUserId = session?.user?.id ?? null;

  useEffect(() => {
    latestLogCreatedAtRef.current = workspace?.logs[0]?.createdAt ?? null;
  }, [workspace?.logs]);

  const fetchBootstrap = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoadingWorkspace(true);
      }
      setLoadError(null);
      try {
        const res = await fetch("/api/bootstrap");
        if (res.status === 401) {
          bootstrapStartedRef.current = false;
          writeAuthHint(false);
          setHasAuthHint(false);
          return;
        }
        if (!res.ok) {
          throw new Error("Failed to load AS ROUTER workspace.");
        }
        const data = (await res.json()) as BootstrapPayload;
        lastBootstrapAtRef.current = Date.now();
        setLastSyncedAt(Date.now());
        setWorkspace(data);
        setHasMoreLogs(data.logs.length >= 100);
      } catch (err: unknown) {
        if (!opts?.silent) {
          setLoadError(
            err instanceof Error ? err.message : "Unable to load workspace."
          );
        }
      } finally {
        if (!opts?.silent) {
          setLoadingWorkspace(false);
        }
      }
    },
    []
  );

  const syncLiveDelta = useCallback(async () => {
    if (liveSyncInFlightRef.current) return;
    liveSyncInFlightRef.current = true;
    try {
      const since = latestLogCreatedAtRef.current;
      const qs = since ? `?since=${encodeURIComponent(since)}` : "";
      const res = await fetch(`/api/live${qs}`);
      if (res.status === 401) {
        bootstrapStartedRef.current = false;
        writeAuthHint(false);
        setHasAuthHint(false);
        return;
      }
      if (!res.ok) return;
      const delta = (await res.json()) as LiveSyncPayload;
      setLastSyncedAt(Date.now());

      let needsFullBootstrap = false;
      setWorkspace((prev) => {
        if (!prev) return prev;

        const existingConnIds = new Set(prev.connections.map((c) => c.id));
        const existingKeyIds = new Set(prev.keys.map((k) => k.id));
        const existingComboIds = new Set(prev.combos.map((c) => c.id));

        if (
          delta.connections.length !== prev.connections.length ||
          delta.keys.length !== prev.keys.length ||
          delta.combos.length !== prev.combos.length ||
          delta.connections.some((c) => !existingConnIds.has(c.id)) ||
          delta.keys.some((k) => !existingKeyIds.has(k.id)) ||
          delta.combos.some((c) => !existingComboIds.has(c.id))
        ) {
          needsFullBootstrap = true;
        }

        const existingLogIds = new Set(prev.logs.map((l) => l.id));
        const newLogs = delta.logs.filter((l) => !existingLogIds.has(l.id));
        const mergedLogs =
          newLogs.length > 0
            ? [...newLogs, ...prev.logs]
                .sort(
                  (a, b) =>
                    new Date(b.createdAt).getTime() -
                    new Date(a.createdAt).getTime()
                )
                .slice(0, 200)
            : prev.logs;

        const connMap = new Map(delta.connections.map((c) => [c.id, c]));
        const nextConnections = prev.connections.map((c) => {
          const u = connMap.get(c.id);
          if (!u) return c;
          return {
            ...c,
            isActive: u.isActive,
            circuitStatus: u.circuitStatus,
            failureCount: u.failureCount,
            cooldownUntil: u.cooldownUntil,
            lastLatencyMs: u.lastLatencyMs,
            lastError: u.lastError,
            usedRequestsToday: u.usedRequestsToday,
            usedTokensToday: u.usedTokensToday,
            usedCostMonth: u.usedCostMonth,
            modelHealth: u.modelHealth,
          };
        });

        const keyMap = new Map(delta.keys.map((k) => [k.id, k]));
        const nextKeys = prev.keys.map((k) => {
          const u = keyMap.get(k.id);
          if (!u) return k;
          return {
            ...k,
            isActive: u.isActive,
            usedTokensToday: u.usedTokensToday,
            usedCostMonth: u.usedCostMonth,
            totalRequests: u.totalRequests,
            totalTokens: u.totalTokens,
            totalCostUsd: u.totalCostUsd,
            lastUsedAt: u.lastUsedAt,
          };
        });

        const comboMap = new Map(delta.combos.map((c) => [c.id, c]));
        const nextCombos = prev.combos.map((combo) => {
          const u = comboMap.get(combo.id);
          if (!u) return combo;
          const tierCountMap = new Map(
            u.tiers.map((t) => [t.id, t.requestCount])
          );
          return {
            ...combo,
            roundRobinCursor: u.roundRobinCursor,
            tiers: combo.tiers.map((t) => {
              const count = tierCountMap.get(t.id);
              return count !== undefined ? { ...t, requestCount: count } : t;
            }),
          };
        });

        return {
          ...prev,
          logs: mergedLogs,
          connections: nextConnections,
          keys: nextKeys,
          combos: nextCombos,
        };
      });

      if (needsFullBootstrap) {
        void fetchBootstrap({ silent: true });
      }
    } catch {
      // ignore transient poll errors
    } finally {
      liveSyncInFlightRef.current = false;
    }
  }, [fetchBootstrap]);

  const refreshWorkspace = useCallback(
    () => fetchBootstrap(),
    [fetchBootstrap]
  );

  useEffect(() => {
    if (
      sessionUserId ||
      (routeArea === "dashboard" && sessionLoading && hasAuthHint)
    ) {
      if (!bootstrapStartedRef.current) {
        bootstrapStartedRef.current = true;
        void fetchBootstrap();
      }
    } else if (!sessionLoading) {
      bootstrapStartedRef.current = false;
      lastBootstrapAtRef.current = 0;
      setWorkspace(null);
    }
  }, [sessionUserId, routeArea, sessionLoading, hasAuthHint, fetchBootstrap]);

  // Real-time SSE Log, Live Activity, Circuit, Telemetry & Workspace Stream (+ Serverless/Fallback Polling)
  useEffect(() => {
    if (!sessionUserId || streamPaused) {
      setSseConnected(false);
      setStreamMode(streamPaused ? "paused" : "reconnecting");
      setActiveRoutes([]);
      return;
    }

    let wasDisconnected = false;
    let disabledByServerless = false;
    let pollTimer: number | null = null;
    setStreamMode("reconnecting");
    const es = new EventSource("/api/logs/stream");

    const stopPolling = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const startPolling = () => {
      if (pollTimer !== null) return;
      void syncLiveDelta();
      pollTimer = window.setInterval(() => {
        if (document.visibilityState === "visible") {
          void syncLiveDelta();
        }
      }, 3500);
    };

    const markConnected = () => {
      if (disabledByServerless) return;
      stopPolling();
      setSseConnected(true);
      setStreamMode("sse");
      setLastSyncedAt(Date.now());
      if (wasDisconnected) {
        wasDisconnected = false;
        void syncLiveDelta();
      }
    };

    es.onopen = markConnected;
    es.addEventListener("connected", markConnected);
    es.addEventListener("serverless_mode", () => {
      disabledByServerless = true;
      wasDisconnected = false;
      setSseConnected(false);
      setStreamMode("polling");
      es.close();
      startPolling();
    });

    es.addEventListener("active_snapshot", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          active?: LiveRouteActivity[];
        };
        if (Array.isArray(data.active)) {
          setActiveRoutes(data.active);
        }
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("activity", (ev) => {
      try {
        const incoming = JSON.parse(
          (ev as MessageEvent).data
        ) as LiveRouteActivity;
        setLastSyncedAt(Date.now());
        setActiveRoutes((prev) => {
          if (incoming.phase === "start") {
            const without = prev.filter(
              (r) => r.requestId !== incoming.requestId
            );
            return [incoming, ...without].slice(0, 8);
          }
          return prev.filter((r) => r.requestId !== incoming.requestId);
        });
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("log", (ev) => {
      try {
        const incoming = JSON.parse((ev as MessageEvent).data) as RequestLog;
        setLastSyncedAt(Date.now());
        setWorkspace((prev) => {
          if (!prev) return prev;
          if (prev.logs.some((l) => l.id === incoming.id)) return prev;
          return {
            ...prev,
            logs: [incoming, ...prev.logs].slice(0, 200),
          };
        });
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("circuit", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          connectionId: string;
          circuitStatus: string;
        };
        setWorkspace((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            connections: prev.connections.map((c) =>
              c.id === data.connectionId
                ? { ...c, circuitStatus: data.circuitStatus }
                : c
            ),
          };
        });
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener("telemetry", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          connectionUpdate?: {
            id: string;
            circuitStatus?: string;
            failureCount?: number;
            cooldownUntil?: string | null;
            lastLatencyMs?: number | null;
            lastError?: string | null;
            usedRequestsToday?: number;
            usedTokensToday?: number;
            usedCostMonth?: number;
            modelHealth?: Record<string, ModelHealthEntry>;
          };
          tierIncrement?: {
            comboId: string;
            tierId: string;
            delta: number;
          };
          keyIncrement?: {
            keyId: string;
            requests: number;
            tokens: number;
            costUsd: number;
            lastUsedAt: string;
          };
        };

        setWorkspace((prev) => {
          if (!prev) return prev;
          let nextConnections = prev.connections;
          let nextCombos = prev.combos;
          let nextKeys = prev.keys;

          if (data.connectionUpdate) {
            const u = data.connectionUpdate;
            nextConnections = prev.connections.map((c) => {
              if (c.id !== u.id) return c;
              return {
                ...c,
                ...(u.circuitStatus !== undefined
                  ? { circuitStatus: u.circuitStatus }
                  : {}),
                ...(u.failureCount !== undefined
                  ? { failureCount: u.failureCount }
                  : {}),
                ...(u.cooldownUntil !== undefined
                  ? { cooldownUntil: u.cooldownUntil }
                  : {}),
                ...(u.lastLatencyMs !== undefined
                  ? { lastLatencyMs: u.lastLatencyMs }
                  : {}),
                ...(u.lastError !== undefined ? { lastError: u.lastError } : {}),
                ...(u.usedRequestsToday !== undefined
                  ? { usedRequestsToday: u.usedRequestsToday }
                  : {}),
                ...(u.usedTokensToday !== undefined
                  ? { usedTokensToday: u.usedTokensToday }
                  : {}),
                ...(u.usedCostMonth !== undefined
                  ? { usedCostMonth: u.usedCostMonth }
                  : {}),
                ...(u.modelHealth !== undefined
                  ? { modelHealth: u.modelHealth }
                  : {}),
              };
            });
          }

          if (data.tierIncrement) {
            const ti = data.tierIncrement;
            nextCombos = prev.combos.map((combo) =>
              combo.id === ti.comboId
                ? {
                    ...combo,
                    tiers: combo.tiers.map((t) =>
                      t.id === ti.tierId
                        ? { ...t, requestCount: t.requestCount + ti.delta }
                        : t
                    ),
                  }
                : combo
            );
          }

          if (data.keyIncrement) {
            const ki = data.keyIncrement;
            nextKeys = prev.keys.map((k) =>
              k.id === ki.keyId
                ? {
                    ...k,
                    totalRequests: k.totalRequests + ki.requests,
                    totalTokens: k.totalTokens + ki.tokens,
                    totalCostUsd: k.totalCostUsd + ki.costUsd,
                    usedTokensToday: k.usedTokensToday + ki.tokens,
                    usedCostMonth: k.usedCostMonth + ki.costUsd,
                    lastUsedAt: ki.lastUsedAt,
                  }
                : k
            );
          }

          return {
            ...prev,
            connections: nextConnections,
            combos: nextCombos,
            keys: nextKeys,
          };
        });
      } catch {
        // ignore malformed telemetry event
      }
    });

    es.addEventListener("workspace", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          entity: "provider" | "combo" | "key" | "wildcard" | "logs";
          action: "upsert" | "delete" | "clear";
          id?: string;
          record?: unknown;
        };

        setWorkspace((prev) => {
          if (!prev) return prev;
          if (data.entity === "logs" && data.action === "clear") {
            return { ...prev, logs: [] };
          }
          if (data.entity === "provider") {
            if (data.action === "delete" && data.id) {
              return {
                ...prev,
                connections: prev.connections.filter((c) => c.id !== data.id),
                combos: prev.combos.map((combo) => ({
                  ...combo,
                  tiers: combo.tiers.filter((t) => t.connectionId !== data.id),
                })),
              };
            }
            if (data.action === "upsert" && data.record) {
              const rec = data.record as ProviderConnection;
              const exists = prev.connections.some((c) => c.id === rec.id);
              const deduped = prev.connections.filter(
                (c, i) => prev.connections.findIndex((x) => x.id === c.id) === i
              );
              return {
                ...prev,
                connections: exists
                  ? deduped.map((c) => (c.id === rec.id ? rec : c))
                  : [rec, ...deduped],
              };
            }
          }
          if (data.entity === "combo") {
            if (data.action === "delete" && data.id) {
              return {
                ...prev,
                combos: prev.combos.filter((c) => c.id !== data.id),
                wildcards: prev.wildcards.filter((w) => w.comboId !== data.id),
              };
            }
            if (data.action === "upsert" && data.record) {
              const rec = data.record as Combo;
              const exists = prev.combos.some((c) => c.id === rec.id);
              const deduped = prev.combos.filter(
                (c, i) => prev.combos.findIndex((x) => x.id === c.id) === i
              );
              return {
                ...prev,
                combos: exists
                  ? deduped.map((c) => (c.id === rec.id ? rec : c))
                  : [rec, ...deduped],
              };
            }
          }
          if (data.entity === "key") {
            if (data.action === "delete" && data.id) {
              return {
                ...prev,
                keys: prev.keys.filter((k) => k.id !== data.id),
              };
            }
            if (data.action === "upsert" && data.record) {
              const rec = data.record as GatewayApiKey;
              const exists = prev.keys.some((k) => k.id === rec.id);
              const deduped = prev.keys.filter(
                (k, i) => prev.keys.findIndex((x) => x.id === k.id) === i
              );
              return {
                ...prev,
                keys: exists
                  ? deduped.map((k) => (k.id === rec.id ? rec : k))
                  : [rec, ...deduped],
              };
            }
          }
          if (data.entity === "wildcard") {
            if (data.action === "delete" && data.id) {
              return {
                ...prev,
                wildcards: prev.wildcards.filter((w) => w.id !== data.id),
              };
            }
            if (data.action === "upsert" && data.record) {
              const rec = data.record as WildcardRoute;
              const exists = prev.wildcards.some((w) => w.id === rec.id);
              const deduped = prev.wildcards.filter(
                (w, i) => prev.wildcards.findIndex((x) => x.id === w.id) === i
              );
              return {
                ...prev,
                wildcards: exists
                  ? deduped.map((w) => (w.id === rec.id ? rec : w))
                  : [rec, ...deduped],
              };
            }
          }
          return prev;
        });
      } catch {
        // ignore malformed workspace event
      }
    });

    es.onerror = () => {
      if (disabledByServerless) return;
      setSseConnected(false);
      setStreamMode("polling");
      wasDisconnected = true;
      startPolling();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        if (Date.now() - lastBootstrapAtRef.current >= 30_000) {
          void fetchBootstrap({ silent: true });
        } else {
          void syncLiveDelta();
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const cleanupTimer = window.setInterval(() => {
      const cutoff = Date.now() - 60_000;
      setActiveRoutes((prev) =>
        prev.filter((r) => new Date(r.timestamp).getTime() > cutoff)
      );
    }, 10_000);

    return () => {
      stopPolling();
      window.clearInterval(cleanupTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      es.close();
      setSseConnected(false);
    };
  }, [sessionUserId, streamPaused, fetchBootstrap, syncLiveDelta]);

  const handleSignOut = async () => {
    writeAuthHint(false);
    setHasAuthHint(false);
    bootstrapStartedRef.current = false;
    lastBootstrapAtRef.current = 0;
    await authClient.signOut();
    setWorkspace(null);
    setSettingsOpen(false);
    navigateTo("/");
    await refetch();
  };

  const handleClearLogs = async () => {
    try {
      const res = await fetch("/api/logs", { method: "DELETE" });
      if (res.ok) {
        setWorkspace((prev) => (prev ? { ...prev, logs: [] } : prev));
        setHasMoreLogs(false);
        notify("Request logs cleared.", "success");
      }
    } catch {
      notify("Failed to clear logs", "error");
    }
  };

  const handleLoadMoreLogs = async () => {
    if (!workspace || loadingMoreLogs) return;
    setLoadingMoreLogs(true);
    try {
      const res = await fetch(
        `/api/logs?limit=100&offset=${workspace.logs.length}`
      );
      if (!res.ok) {
        notify("Failed to load older logs", "error");
        return;
      }
      const data = (await res.json()) as {
        logs?: RequestLog[];
        hasMore?: boolean;
      };
      const incoming = Array.isArray(data.logs) ? data.logs : [];
      setWorkspace((prev) => {
        if (!prev) return prev;
        const existingIds = new Set(prev.logs.map((l) => l.id));
        const merged = [
          ...prev.logs,
          ...incoming.filter((l) => !existingIds.has(l.id)),
        ];
        return { ...prev, logs: merged };
      });
      setHasMoreLogs(Boolean(data.hasMore));
    } catch {
      notify("Network error loading logs", "error");
    } finally {
      setLoadingMoreLogs(false);
    }
  };

  if (routeArea === "home") {
    return (
      <MotionConfig reducedMotion="user">
        <LandingPage
          isAuthenticated={Boolean(session?.user) || (sessionLoading && hasAuthHint)}
          onOpenDashboard={() => navigateTo("/dashboard")}
          onOpenAuth={(mode) => {
            navigateTo(mode === "signup" ? "/signup" : "/login");
          }}
        />
      </MotionConfig>
    );
  }

  if (!session?.user && (routeArea === "login" || routeArea === "signup")) {
    return (
      <MotionConfig reducedMotion="user">
        <AuthGate
          initialMode={routeArea === "signup" ? "signup" : "signin"}
          onBackHome={() => navigateTo("/")}
          onAuthenticated={async () => {
            writeAuthHint(true);
            setHasAuthHint(true);
            navigateTo("/dashboard", true);
            await refetch();
          }}
        />
      </MotionConfig>
    );
  }

  if (sessionLoading && !initialSessionChecked) {
    return (
      <div className="min-h-screen bg-canvas text-ink-muted flex flex-col items-center justify-center gap-3 text-sm">
        <img
          src="/assets/as-logo.svg"
          alt="AS ROUTER"
          className="h-7 w-auto object-contain animate-pulse drop-shadow-[0_0_14px_rgba(99,102,241,0.32)]"
        />
        <span>Loading AS ROUTER...</span>
      </div>
    );
  }

  if (!session?.user) {
    return (
      <MotionConfig reducedMotion="user">
        <LandingPage
          onOpenAuth={(mode) => {
            navigateTo(mode === "signup" ? "/signup" : "/login");
          }}
        />
      </MotionConfig>
    );
  }

  const activeNavItem = NAV_ITEMS.find((n) => n.id === activeTab);
  const activeNavLabel = activeNavItem?.label || "Overview";
  const activeNavAccent = activeNavItem?.accent || "#818CF8";

  return (
    <MotionConfig reducedMotion="user">
    <div className="min-h-screen bg-canvas text-ink flex relative overflow-x-hidden">
      {/* Subtle Static Radial Ambient Glow (Zero GPU blur overhead) */}
      <div
        className="pointer-events-none fixed inset-0 z-0 overflow-hidden"
        aria-hidden="true"
        style={{
          backgroundImage:
            "radial-gradient(520px 320px at 30% 0%, rgba(99, 102, 241, 0.08), transparent 70%), radial-gradient(460px 320px at 95% 22%, rgba(56, 189, 248, 0.06), transparent 70%)",
        }}
      />

      {/* Sidebar Navigation (Desktop 248px) */}
      <aside className="hidden md:flex md:w-[248px] md:flex-col md:fixed md:inset-y-0 z-20 bg-surface border-r border-hairline">
        <div className="h-16 px-5 flex items-center justify-between border-b border-hairline">
          <div className="flex items-center gap-2.5">
            <img
              src="/assets/as-logo.svg"
              alt="AS ROUTER"
              className="h-5 w-auto object-contain shrink-0"
            />
            <span className="font-display text-base font-bold tracking-tight text-ink whitespace-nowrap">
              AS ROUTER
            </span>
          </div>
        </div>

        <nav className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-1">
          {NAV_ITEMS.map((item, idx) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            const showGroup =
              idx > 0 && item.group !== NAV_ITEMS[idx - 1].group;
            return (
              <React.Fragment key={item.id}>
                {showGroup && (
                  <div className="pt-3 pb-1 px-3 text-[10px] font-mono uppercase tracking-wider text-ink-dim select-none">
                    {item.group}
                  </div>
                )}
              <button
                type="button"
                onClick={() => navigateTab(item.id)}
                className={`relative w-full flex items-center justify-between px-3 py-2.5 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  isActive
                    ? "text-ink"
                    : "text-ink-muted hover:text-ink hover:bg-elevated/60"
                }`}
              >
                {isActive && (
                  <span
                    className="absolute inset-0 bg-elevated border border-hairline-strong rounded-lg"
                    style={{
                      boxShadow: `inset 2px 0 0 ${item.accent}`,
                    }}
                  />
                )}
                <span className="relative z-10 flex items-center gap-2.5">
                  <Icon
                    className="w-4 h-4 transition-colors"
                    style={{ color: isActive ? item.accent : `${item.accent}B3` }}
                  />
                  <span>{item.label}</span>
                </span>
                {item.id === "provider-list" && (
                  <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                    {LLM_PROVIDER_PRESETS.length}
                  </span>
                )}
                {item.id === "provider-connected" && workspace && (
                  <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                    {
                      workspace.connections.filter(
                        (c) => !isNonLlmProvider(c.provider)
                      ).length
                    }
                  </span>
                )}
                {item.id === "search-providers" && (
                  <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                    {(() => {
                      const sc = workspace
                        ? workspace.connections.filter((c) =>
                            isSearchProvider(c.provider)
                          ).length
                        : 0;
                      return sc > 0
                        ? `${sc}/${SEARCH_PROVIDER_PRESETS.length}`
                        : SEARCH_PROVIDER_PRESETS.length;
                    })()}
                  </span>
                )}
                {item.id === "audio-providers" && (
                  <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                    {(() => {
                      const ac = workspace
                        ? workspace.connections.filter((c) =>
                            isAudioProvider(c.provider)
                          ).length
                        : 0;
                      return ac > 0
                        ? `${ac}/${AUDIO_PROVIDER_PRESETS.length}`
                        : AUDIO_PROVIDER_PRESETS.length;
                    })()}
                  </span>
                )}
                {item.id === "logs" && workspace && (
                  <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                    {workspace.logs.length}
                  </span>
                )}
              </button>
              </React.Fragment>
            );
          })}
        </nav>

        <div className="p-3.5 border-t border-hairline flex items-center justify-between gap-2">
          <div className="text-xs min-w-0">
            <div className="text-ink font-medium truncate">
              {session.user.name}
            </div>
            <div className="text-ink-muted truncate">{session.user.email}</div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => navigateTo("/")}
              title="Home"
              aria-label="Home"
              className="w-8 h-8 inline-flex items-center justify-center bg-surface hover:bg-elevated border border-hairline hover:border-indigo-400/50 rounded-lg transition-colors"
            >
              <Home className="w-3.5 h-3.5 text-indigo-400" />
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              title="Account Settings"
              aria-label="Account Settings"
              className="w-8 h-8 inline-flex items-center justify-center text-ink-muted hover:text-indigo-400 bg-surface hover:bg-elevated border border-hairline rounded-lg transition-colors"
            >
              <Settings className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              title="Sign out"
              aria-label="Sign out"
              className="w-8 h-8 inline-flex items-center justify-center text-ink-muted hover:text-ink bg-surface hover:bg-elevated border border-hairline rounded-lg transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22, ease: "easeOut" }}
            onClick={() => setMobileMenuOpen(false)}
            className="fixed inset-0 z-50 md:hidden bg-black/70 flex"
          >
            <motion.div
              ref={mobileDrawerRef}
              role="dialog"
              aria-modal="true"
              aria-label="Navigation menu"
              tabIndex={-1}
              initial={{ x: "-100%" }}
              animate={{ x: 0 }}
              exit={{ x: "-100%" }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-64 bg-surface border-r border-hairline h-full flex flex-col justify-between p-4 outline-none"
            >
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="flex items-center justify-between pb-4 border-b border-hairline shrink-0">
                <div className="flex items-center gap-2.5">
                  <img
                    src="/assets/as-logo.svg"
                    alt="AS ROUTER"
                    className="h-5 w-auto object-contain shrink-0 drop-shadow-[0_0_8px_rgba(56,189,248,0.25)]"
                  />
                  <span className="font-display text-base font-bold text-ink">
                    AS ROUTER
                  </span>
                </div>
                <button
                  type="button"
                  aria-label="Close navigation"
                  onClick={() => setMobileMenuOpen(false)}
                  className="w-8 h-8 inline-flex items-center justify-center rounded-lg text-ink-muted hover:text-ink hover:bg-elevated transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <nav className="mt-3 flex-1 min-h-0 overflow-y-auto space-y-1 pr-1">
                {NAV_ITEMS.map((item, idx) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.id;
                  const showGroup =
                    idx > 0 && item.group !== NAV_ITEMS[idx - 1].group;
                  return (
                    <React.Fragment key={item.id}>
                      {showGroup && (
                        <div className="pt-3 pb-1 px-3 text-[10px] font-mono uppercase tracking-wider text-ink-dim select-none">
                          {item.group}
                        </div>
                      )}
                    <button
                      type="button"
                      onClick={() => {
                        navigateTab(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className={`relative w-full flex items-center gap-2.5 px-3 py-2.5 text-sm font-medium rounded-lg whitespace-nowrap ${
                        isActive
                          ? "text-ink"
                          : "text-ink-muted hover:text-ink"
                      }`}
                    >
                      {isActive && (
                        <motion.span
                          layoutId="mobile-nav-pill"
                          transition={{ type: "spring", stiffness: 360, damping: 32 }}
                          className="absolute inset-0 bg-elevated border border-hairline-strong rounded-lg"
                          style={{ boxShadow: `inset 2px 0 0 ${item.accent}` }}
                        />
                      )}
                      <Icon
                        className="relative z-10 w-4 h-4"
                        style={{ color: isActive ? item.accent : `${item.accent}B3` }}
                      />
                      <span className="relative z-10 flex-1 text-left">
                        {item.label}
                      </span>
                      {item.id === "provider-list" && (
                        <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                          {LLM_PROVIDER_PRESETS.length}
                        </span>
                      )}
                      {item.id === "provider-connected" && workspace && (
                        <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                          {
                            workspace.connections.filter(
                              (c) => !isNonLlmProvider(c.provider)
                            ).length
                          }
                        </span>
                      )}
                      {item.id === "search-providers" && (
                        <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                          {(() => {
                            const sc = workspace
                              ? workspace.connections.filter((c) =>
                                  isSearchProvider(c.provider)
                                ).length
                              : 0;
                            return sc > 0
                              ? `${sc}/${SEARCH_PROVIDER_PRESETS.length}`
                              : SEARCH_PROVIDER_PRESETS.length;
                          })()}
                        </span>
                      )}
                      {item.id === "audio-providers" && (
                        <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                          {(() => {
                            const ac = workspace
                              ? workspace.connections.filter((c) =>
                                  isAudioProvider(c.provider)
                                ).length
                              : 0;
                            return ac > 0
                              ? `${ac}/${AUDIO_PROVIDER_PRESETS.length}`
                              : AUDIO_PROVIDER_PRESETS.length;
                          })()}
                        </span>
                      )}
                      {item.id === "logs" && workspace && (
                        <span className="relative z-10 font-mono text-xs text-ink-muted tabular-nums">
                          {workspace.logs.length}
                        </span>
                      )}
                    </button>
                    </React.Fragment>
                  );
                })}
              </nav>
              <button
                type="button"
                onClick={async () => {
                  const baseUrl =
                    workspace?.environment.gatewayEndpoint ||
                    (typeof window !== "undefined"
                      ? `${window.location.origin}/v1`
                      : "");
                  if (!baseUrl) return;
                  try {
                    await navigator.clipboard.writeText(baseUrl);
                    setCopiedBaseUrl(true);
                    notify("Base URL copied.", "success");
                    setTimeout(() => setCopiedBaseUrl(false), 1800);
                  } catch {
                    notify("Clipboard access denied", "error");
                  }
                }}
                className="mt-3 mb-3 w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-ink-2 hover:text-ink bg-canvas hover:bg-elevated border border-hairline rounded-lg transition-colors"
              >
                {copiedBaseUrl ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Base URL Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Copy Gateway Base URL</span>
                  </>
                )}
              </button>
            </div>
            <div className="pt-3 border-t border-hairline flex items-center justify-between gap-2">
              <div className="text-xs min-w-0">
                <div className="text-ink font-medium truncate">
                  {session.user.name}
                </div>
                <div className="text-ink-muted truncate">
                  {session.user.email}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    navigateTo("/");
                  }}
                  title="Home"
                  aria-label="Home"
                  className="w-8 h-8 inline-flex items-center justify-center bg-surface hover:bg-elevated border border-hairline rounded-lg"
                >
                  <Home className="w-3.5 h-3.5 text-indigo-400" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setSettingsOpen(true);
                  }}
                  title="Account Settings"
                  aria-label="Account Settings"
                  className="w-8 h-8 inline-flex items-center justify-center text-ink-muted hover:text-indigo-400 bg-surface hover:bg-elevated border border-hairline rounded-lg"
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={handleSignOut}
                  title="Sign out"
                  aria-label="Sign out"
                  className="w-8 h-8 inline-flex items-center justify-center text-ink-muted hover:text-ink bg-surface hover:bg-elevated border border-hairline rounded-lg"
                >
                  <LogOut className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
        )}
      </AnimatePresence>

      {/* Main Content Area */}
      <div className="flex-1 md:pl-[248px] flex flex-col min-w-0 relative z-10">
        {/* Top Bar Contract */}
        <header className="h-16 px-3 sm:px-8 border-b border-hairline flex items-center justify-between gap-2 sm:gap-4 sticky top-0 z-30 bg-surface">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden w-9 h-9 inline-flex items-center justify-center rounded-lg text-ink-muted hover:text-ink hover:bg-elevated transition-colors shrink-0"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <img
                src="/assets/as-logo.svg"
                alt="AS ROUTER"
                className="h-4 w-auto object-contain sm:hidden shrink-0 drop-shadow-[0_0_8px_rgba(56,189,248,0.22)]"
              />
              <span className="text-ink-muted hidden sm:inline">
                AS ROUTER
              </span>
              <span className="text-ink-dim hidden sm:inline">/</span>
              <span
                className="font-medium truncate transition-colors"
                style={{ color: activeNavAccent }}
              >
                {activeNavLabel}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <ThemeToggle />

            <button
              type="button"
              onClick={() => setCommandPaletteOpen(true)}
              aria-label="Open command palette"
              title="Command Palette (Cmd+K / Ctrl+K)"
              className="inline-flex items-center justify-center gap-2 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-ink-muted hover:text-ink bg-surface hover:bg-elevated border border-hairline rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Search className="w-3.5 h-3.5 text-indigo-400" />
              <span className="hidden lg:inline">Search commands...</span>
              <kbd className="hidden sm:inline-block px-1.5 py-0.5 text-[10px] font-mono bg-canvas border border-hairline rounded text-ink-muted">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={async () => {
                const baseUrl =
                  workspace?.environment.gatewayEndpoint ||
                  (typeof window !== "undefined"
                    ? `${window.location.origin}/v1`
                    : "");
                if (!baseUrl) return;
                try {
                  await navigator.clipboard.writeText(baseUrl);
                  setCopiedBaseUrl(true);
                  notify("Base URL copied.", "success");
                  setTimeout(() => setCopiedBaseUrl(false), 1800);
                } catch {
                  notify("Clipboard access denied", "error");
                }
              }}
              className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-ink-2 hover:text-ink bg-surface hover:bg-elevated border border-hairline rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {copiedBaseUrl ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-400" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-ink-muted" />
                  <span>Copy Base URL</span>
                </>
              )}
            </button>

            {activeTab !== "keys" && (
              <button
                type="button"
                onClick={() => {
                  navigateTab("keys");
                  setOpenCreateKeyCounter((c) => c + 1);
                }}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-ink-2 hover:text-ink bg-surface hover:bg-elevated border border-hairline rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5 text-indigo-400" />
                <span className="sm:hidden">New Key</span>
                <span className="hidden sm:inline">New API Key</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 px-4 sm:px-8 py-6 max-w-[1280px] w-full mx-auto">

          {loadError && (
            <div className="mb-5 px-4 py-3 rounded-lg border border-red-500/30 bg-red-500/10 text-xs text-red-300 flex items-center justify-between">
              <span>{loadError}</span>
              <button
                type="button"
                onClick={refreshWorkspace}
                className="underline font-medium"
              >
                Retry
              </button>
            </div>
          )}

          {loadingWorkspace && !workspace ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-28 bg-surface border border-hairline rounded-lg animate-pulse"
                  />
                ))}
              </div>
              <div className="h-64 bg-surface border border-hairline rounded-lg animate-pulse" />
            </div>
          ) : workspace ? (
            <motion.div
              key={activeTab}
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.12, ease: "easeOut" }}
            >
                {activeTab === "overview" && (
                  <OverviewView
                    environment={workspace.environment}
                    keys={workspace.keys}
                    connections={workspace.connections}
                    combos={workspace.combos}
                    logs={workspace.logs}
                    activeRoutes={activeRoutes}
                    streamMode={streamMode}
                    streamPaused={streamPaused}
                    lastSyncedAt={lastSyncedAt}
                    onToggleStreamPause={() => setStreamPaused((p) => !p)}
                    onNavigate={navigateTab}
                    onRefresh={refreshWorkspace}
                    onNotify={notify}
                  />
                )}
                {(activeTab === "provider-list" ||
                  activeTab === "provider-connected" ||
                  activeTab === "search-providers" ||
                  activeTab === "audio-providers") && (
                  <ProvidersView
                    section={
                      activeTab === "provider-list"
                        ? "list"
                        : activeTab === "search-providers"
                          ? "search"
                          : activeTab === "audio-providers"
                            ? "audio"
                            : "connected"
                    }
                    connections={workspace.connections}
                    gatewayEndpoint={workspace.environment.gatewayEndpoint}
                    serverGeminiKeyAvailable={Boolean(
                      workspace.environment.serverGeminiKeyAvailable
                    )}
                    onNavigateSection={(sec) =>
                      navigateTab(
                        sec === "list"
                          ? "provider-list"
                          : sec === "search"
                            ? "search-providers"
                            : sec === "audio"
                              ? "audio-providers"
                              : "provider-connected"
                      )
                    }
                    onOpenSearchTab={() => navigateTab("search")}
                    onRefresh={refreshWorkspace}
                    onUpdateWorkspace={setWorkspace}
                    onNotify={notify}
                  />
                )}
                {activeTab === "models" && (
                  <ModelsView
                    combos={workspace.combos}
                    connections={workspace.connections}
                    onConnectProvider={() => navigateTab("provider-list")}
                    onTestInPlayground={(modelId) =>
                      openPlaygroundWith({ model: modelId })
                    }
                    onUpdateWorkspace={setWorkspace}
                    onRefresh={refreshWorkspace}
                    onNotify={notify}
                  />
                )}
                {activeTab === "combos" && (
                  <CombosView
                    combos={workspace.combos}
                    connections={workspace.connections}
                    wildcards={workspace.wildcards}
                    onRefresh={refreshWorkspace}
                    onUpdateWorkspace={setWorkspace}
                    onNotify={notify}
                  />
                )}
                {activeTab === "keys" && (
                  <ApiKeysView
                    keys={workspace.keys}
                    combos={workspace.combos}
                    openCreateCounter={openCreateKeyCounter}
                    onRefresh={refreshWorkspace}
                    onUpdateWorkspace={setWorkspace}
                    onNotify={notify}
                  />
                )}
                {activeTab === "search" && (
                  <SearchView
                    connections={workspace.connections}
                    gatewayEndpoint={workspace.environment.gatewayEndpoint}
                    onConnectSearchProvider={() =>
                      navigateTab("search-providers")
                    }
                    onRefresh={refreshWorkspace}
                    onNotify={notify}
                  />
                )}
                {activeTab === "logs" && (
                  <LogsView
                    logs={workspace.logs}
                    hasMoreLogs={hasMoreLogs}
                    loadingMoreLogs={loadingMoreLogs}
                    sseConnected={
                      sseConnected || streamMode === "polling"
                    }
                    streamPaused={streamPaused}
                    onTogglePause={() => setStreamPaused((p) => !p)}
                    onLoadMoreLogs={handleLoadMoreLogs}
                    onClearLogs={handleClearLogs}
                    onOpenPlayground={() => navigateTab("playground")}
                    onReplayInPlayground={(modelId) =>
                      openPlaygroundWith({ model: modelId })
                    }
                    onNotify={notify}
                  />
                )}
                {activeTab === "playground" && (
                  <PlaygroundView
                    combos={workspace.combos}
                    connections={workspace.connections}
                    launchRequest={playgroundLaunch}
                    onConnectProvider={() => navigateTab("provider-list")}
                    onRefresh={refreshWorkspace}
                    onNotify={notify}
                  />
                )}
              </motion.div>
          ) : null}
        </main>
      </div>

      {/* Floating Toast Notification */}
      <AnimatePresence>
        {toast && (
          <motion.div
            key={toast.message}
            role="status"
            aria-live="polite"
            initial={{ opacity: 0, y: 16, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.96 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className={`fixed bottom-5 right-4 left-4 sm:left-auto sm:max-w-sm z-50 px-4 py-3 rounded-xl border text-xs flex items-center justify-between gap-3 shadow-2xl backdrop-blur-md ${
              toast.tone === "error"
                ? "bg-surface/95 border-red-500/40 text-red-200"
                : "bg-surface/95 border-emerald-500/40 text-emerald-200"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {toast.tone === "error" ? (
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
              <span className="leading-snug">{toast.message}</span>
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => {
                if (toastTimerRef.current !== null) {
                  window.clearTimeout(toastTimerRef.current);
                  toastTimerRef.current = null;
                }
                setToast(null);
              }}
              className="text-current opacity-75 hover:opacity-100 shrink-0 p-1 rounded-md hover:bg-elevated/60"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {commandPaletteOpen && (
          <CommandPalette
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            navItems={NAV_ITEMS}
            combos={workspace?.combos || []}
            connections={workspace?.connections || []}
            onNavigateTab={(tabId) => navigateTab(tabId as NavTab)}
            onOpenPlaygroundModel={(modelId) =>
              openPlaygroundWith({ model: modelId })
            }
            onCreateApiKey={() => {
              navigateTab("keys");
              setOpenCreateKeyCounter((c) => c + 1);
            }}
            onCopyBaseUrl={async () => {
              const baseUrl =
                workspace?.environment.gatewayEndpoint ||
                (typeof window !== "undefined"
                  ? `${window.location.origin}/v1`
                  : "");
              if (!baseUrl) return;
              try {
                await navigator.clipboard.writeText(baseUrl);
                setCopiedBaseUrl(true);
                notify("Base URL copied.", "success");
                setTimeout(() => setCopiedBaseUrl(false), 1800);
              } catch {
                notify("Clipboard access denied", "error");
              }
            }}
            onClearCache={async () => {
              try {
                const res = await fetch("/api/cache/clear", { method: "POST" });
                if (res.ok) {
                  notify("Response cache cleared.", "success");
                } else {
                  notify("Failed to clear response cache.", "error");
                }
              } catch {
                notify("Network error clearing cache.", "error");
              }
            }}
            onRefreshWorkspace={() => {
              void refreshWorkspace();
            }}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {settingsOpen && (
          <AccountSettingsModal
            userName={session.user.name}
            userEmail={session.user.email}
            hasPassword={workspace?.user?.hasPassword ?? false}
            authProviders={workspace?.user?.authProviders ?? []}
            onClose={() => setSettingsOpen(false)}
            onUpdated={async () => {
              await refetch();
            }}
            onNotify={notify}
          />
        )}
      </AnimatePresence>
    </div>
    </MotionConfig>
  );
}
