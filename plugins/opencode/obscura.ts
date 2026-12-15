import type { Plugin } from "@opencode/plugin";
import { CdpWebSocket } from "./obscura-ws";

export type ObscuraContext = Plugin.Context;

export const OBSCURA_FETCH_TOOL = "obscura_fetch";
export const OBSCURA_SCRAPE_TOOL = "obscura_scrape";
export const OBSCURA_IDENTITY_TOOL = "obscura_identity";
export const OBSCURA_CDP_TOOL = "obscura_cdp";
export const OBSCURA_CDP_COMMAND_TOOL = "obscura_cdp_command";
export const OBSCURA_TOOL_NAMES = [
  OBSCURA_FETCH_TOOL,
  OBSCURA_SCRAPE_TOOL,
  OBSCURA_IDENTITY_TOOL,
  OBSCURA_CDP_TOOL,
  OBSCURA_CDP_COMMAND_TOOL,
] as const;

export type ObscuraProtocol = "auto" | "mcp" | "cdp";
export type ObscuraPlatform = "windows" | "macos" | "linux" | "host";

export interface ObscuraDefaults {
  stealth?: boolean;
  proxy?: string;
  userAgent?: string;
  platform?: ObscuraPlatform;
  obeyRobots?: boolean;
  allowPrivateNetwork?: boolean;
  storageDir?: string;
  identity?: string;
  v8Flags?: string;
  verbose?: boolean;
  fontDirs?: string[];
}

export interface ObscuraMcpConfig {
  enabled: boolean;
  mode: "none" | "local" | "remote";
  remoteURL?: string;
  token?: string;
  headers?: Record<string, string>;
  command: string;
  args: string[];
  env: Record<string, string>;
  slim: boolean;
  webSearch: boolean;
}

export interface ObscuraConfig {
  enabled: true;
  remote: boolean;
  baseURL?: string;
  cdpURL?: string;
  protocol: ObscuraProtocol;
  command: string;
  port: number;
  token?: string;
  defaults: ObscuraDefaults;
  mcp: ObscuraMcpConfig;
}

type Warn = (message: string) => void;

const PLATFORMS: readonly ObscuraPlatform[] = ["windows", "macos", "linux", "host"];
const PROTOCOLS: readonly ObscuraProtocol[] = ["auto", "mcp", "cdp"];
const ENV_PATTERN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const CLI_OUTPUT_LIMIT = 2_000_000;
const TOOL_OUTPUT_LIMIT = 200_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n...[truncated ${value.length - limit} chars]`;
}

function resolveEnvText(value: string): string {
  return value.replace(ENV_PATTERN, (_match, name: string) => process.env[name] ?? "");
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

interface ParsedUrl {
  present: boolean;
  valid: boolean;
  value?: string;
}

function parseUrlOption(value: unknown, label: string, warn: Warn, httpOnly = false): ParsedUrl {
  if (value === undefined || value === null) return { present: false, valid: true };
  if (typeof value !== "string" || value.trim().length === 0) {
    warn(`${label} must be a non-empty URL; ignored.`);
    return { present: true, valid: false };
  }
  try {
    const resolved = resolveEnvText(value.trim());
    const parsed = new URL(resolved);
    const allowed = httpOnly ? ["http:", "https:"] : ["http:", "https:", "ws:", "wss:"];
    if (!allowed.includes(parsed.protocol)) {
      throw new Error(`unsupported protocol ${parsed.protocol}`);
    }
    return { present: true, valid: true, value: stripTrailingSlash(resolved) };
  } catch (error) {
    warn(`${label} is not a valid URL (${error instanceof Error ? error.message : String(error)}); ignored.`);
    return { present: true, valid: false };
  }
}

function protocolKind(url: string): "mcp" | "cdp" {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") return "cdp";
    if (/\/mcp\/?$/i.test(parsed.pathname)) return "mcp";
  } catch {
    // Invalid URLs were already rejected during parsing.
  }
  return "cdp";
}

function mcpEndpointFromBase(baseURL: string): string {
  try {
    const parsed = new URL(baseURL);
    if (!/\/mcp\/?$/i.test(parsed.pathname)) {
      parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/mcp`;
    }
    return stripTrailingSlash(parsed.toString());
  } catch {
    return `${stripTrailingSlash(baseURL)}/mcp`;
  }
}

function parseToken(value: unknown, label: string, warn: Warn): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    warn(`${label} must be a non-empty string; ignored.`);
    return undefined;
  }
  const resolved = resolveEnvText(value.trim());
  if (resolved.length === 0) {
    warn(`${label} resolved to an empty string; ignored.`);
    return undefined;
  }
  return resolved;
}

function parseOptionalString(value: unknown, label: string, warn: Warn): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    warn(`${label} must be a non-empty string; ignored.`);
    return undefined;
  }
  return value.trim();
}

function parseBoolean(value: unknown, label: string, warn: Warn): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    warn(`${label} must be a boolean; ignored.`);
    return undefined;
  }
  return value;
}

function parseDefaults(raw: unknown, warn: Warn): ObscuraDefaults {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) {
    warn("obscura.defaults must be an object; ignored.");
    return {};
  }
  const defaults: ObscuraDefaults = {};
  const stealth = parseBoolean(raw.stealth, "obscura.defaults.stealth", warn);
  if (stealth !== undefined) defaults.stealth = stealth;
  const obeyRobots = parseBoolean(raw.obeyRobots, "obscura.defaults.obeyRobots", warn);
  if (obeyRobots !== undefined) defaults.obeyRobots = obeyRobots;
  const allowPrivateNetwork = parseBoolean(raw.allowPrivateNetwork, "obscura.defaults.allowPrivateNetwork", warn);
  if (allowPrivateNetwork !== undefined) defaults.allowPrivateNetwork = allowPrivateNetwork;
  const verbose = parseBoolean(raw.verbose, "obscura.defaults.verbose", warn);
  if (verbose !== undefined) defaults.verbose = verbose;

  for (const key of ["proxy", "userAgent", "storageDir", "identity", "v8Flags"] as const) {
    const parsed = parseOptionalString(raw[key], `obscura.defaults.${key}`, warn);
    if (parsed !== undefined) defaults[key] = resolveEnvText(parsed);
  }
  if (raw.platform !== undefined && raw.platform !== null) {
    if (typeof raw.platform === "string" && PLATFORMS.includes(raw.platform as ObscuraPlatform)) {
      defaults.platform = raw.platform as ObscuraPlatform;
    } else {
      warn(`obscura.defaults.platform must be one of ${PLATFORMS.join(", ")}; ignored.`);
    }
  }
  if (raw.fontDirs !== undefined && raw.fontDirs !== null) {
    if (!Array.isArray(raw.fontDirs)) {
      warn("obscura.defaults.fontDirs must be an array of strings; ignored.");
    } else {
      const dirs = raw.fontDirs
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => resolveEnvText(entry.trim()));
      if (dirs.length !== raw.fontDirs.length) warn("obscura.defaults.fontDirs contains invalid entries; ignored.");
      if (dirs.length > 0) defaults.fontDirs = dirs;
    }
  }
  return defaults;
}

function parseStringRecord(value: unknown, label: string, warn: Warn): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) {
    warn(`${label} must be an object of string values; ignored.`);
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      warn(`${label}.${key} must be a string; ignored.`);
      continue;
    }
    result[key] = resolveEnvText(entry);
  }
  return result;
}

export function resolveObscuraConfig(raw: unknown, warn: Warn = () => {}): ObscuraConfig | null {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) {
    return resolveObscuraConfig({ enabled: true }, warn);
  }
  if (!isRecord(raw)) {
    warn("obscura must be an object; integration disabled.");
    return null;
  }
  if (raw.enabled === false) return null;
  if (raw.enabled !== true) {
    warn("obscura.enabled must be true; integration disabled.");
    return null;
  }

  let invalidTopLevelUrl = false;
  const baseParsed = parseUrlOption(raw.baseURL, "obscura.baseURL", warn);
  if (baseParsed.present && !baseParsed.valid) invalidTopLevelUrl = true;
  const cdpParsed = parseUrlOption(raw.cdpURL, "obscura.cdpURL", warn);
  if (cdpParsed.present && !cdpParsed.valid) invalidTopLevelUrl = true;
  const mcpUrlParsed = parseUrlOption(raw.mcpURL, "obscura.mcpURL", warn, true);
  if (mcpUrlParsed.present && !mcpUrlParsed.valid) invalidTopLevelUrl = true;
  if (invalidTopLevelUrl) return null;

  let protocol: ObscuraProtocol = "auto";
  if (raw.protocol !== undefined && raw.protocol !== null) {
    if (typeof raw.protocol === "string" && PROTOCOLS.includes(raw.protocol as ObscuraProtocol)) {
      protocol = raw.protocol as ObscuraProtocol;
    } else {
      warn(`obscura.protocol must be one of ${PROTOCOLS.join(", ")}; using auto.`);
    }
  }

  const baseURL = baseParsed.value;
  const explicitCdpURL = cdpParsed.value;
  const explicitMcpURL = mcpUrlParsed.value;

  let command = "obscura";
  if (raw.command !== undefined && raw.command !== null) {
    if (typeof raw.command === "string" && raw.command.trim().length > 0) {
      command = resolveEnvText(raw.command.trim());
    } else {
      warn("obscura.command must be a non-empty string; using obscura.");
    }
  }

  let port = 9222;
  if (raw.port !== undefined && raw.port !== null) {
    if (typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535) {
      port = raw.port;
    } else {
      warn("obscura.port must be an integer between 1 and 65535; using 9222.");
    }
  }

  const token = parseToken(raw.token, "obscura.token", warn);
  const defaults = parseDefaults(raw.defaults, warn);

  let mcpBlock: Record<string, unknown> = {};
  if (raw.mcp !== undefined && raw.mcp !== null) {
    if (isRecord(raw.mcp)) {
      mcpBlock = raw.mcp;
    } else {
      warn("obscura.mcp must be an object; ignored.");
    }
  }

  const mcpEnabled = parseBoolean(mcpBlock.enabled, "obscura.mcp.enabled", warn);
  const mcpUrlParsedBlock = parseUrlOption(mcpBlock.url, "obscura.mcp.url", warn, true);
  if (mcpUrlParsedBlock.present && !mcpUrlParsedBlock.valid) return null;
  const mcpURL = mcpUrlParsedBlock.value;
  let mcpCommand = command;
  if (mcpBlock.command !== undefined && mcpBlock.command !== null) {
    if (typeof mcpBlock.command === "string" && mcpBlock.command.trim().length > 0) {
      mcpCommand = resolveEnvText(mcpBlock.command.trim());
    } else {
      warn("obscura.mcp.command must be a non-empty string; using obscura.command.");
    }
  }
  let mcpArgs: string[] = [];
  if (mcpBlock.args !== undefined && mcpBlock.args !== null) {
    if (!Array.isArray(mcpBlock.args)) {
      warn("obscura.mcp.args must be an array of strings; ignored.");
    } else {
      mcpArgs = [];
      for (const entry of mcpBlock.args) {
        if (typeof entry === "string") mcpArgs.push(resolveEnvText(entry));
        else warn("obscura.mcp.args entries must be strings; ignored.");
      }
    }
  }
  const mcpEnv = parseStringRecord(mcpBlock.env, "obscura.mcp.env", warn);
  const mcpHeaders = parseStringRecord(mcpBlock.headers, "obscura.mcp.headers", warn);
  const mcpToken = parseToken(mcpBlock.token, "obscura.mcp.token", warn);
  const slim = parseBoolean(mcpBlock.slim, "obscura.mcp.slim", warn) ?? false;
  const webSearch = parseBoolean(mcpBlock.webSearch, "obscura.mcp.webSearch", warn) ?? false;
  if (slim && webSearch) {
    warn(
      "obscura.mcp.slim hides the optional web_search tool from the advertised MCP tool list; the tool remains callable by name, but clients that rely on discovery will not see it.",
    );
  }

  const baseKind = baseURL ? protocolKind(baseURL) : undefined;
  const baseIsMcp = protocol === "mcp" ? true : protocol === "cdp" ? false : baseKind === "mcp";
  const baseIsCdp = baseURL !== undefined && !baseIsMcp;

  const cdpURL = explicitCdpURL ?? (baseIsCdp ? baseURL : undefined);
  const remoteMcpURL =
    mcpURL ??
    explicitMcpURL ??
    (baseURL && baseIsMcp ? (protocolKind(baseURL) === "mcp" ? baseURL : mcpEndpointFromBase(baseURL)) : undefined);
  const remote = Boolean(baseURL || explicitCdpURL || explicitMcpURL || mcpURL);

  let mcpMode: ObscuraMcpConfig["mode"];
  if (mcpEnabled === false) mcpMode = "none";
  else if (remoteMcpURL) mcpMode = "remote";
  else if (remote) {
    if (mcpEnabled === true) {
      warn("obscura.mcp.enabled is ignored in remote mode without `mcpURL`/`mcp.url`; remote instances are not started locally.");
    }
    mcpMode = "none";
  } else mcpMode = "local";

  const effectiveMcpToken = mcpToken ?? token;
  const mcp: ObscuraMcpConfig = {
    enabled: mcpMode !== "none",
    mode: mcpMode,
    ...(mcpMode === "remote" && remoteMcpURL ? { remoteURL: remoteMcpURL } : {}),
    ...(effectiveMcpToken ? { token: effectiveMcpToken } : {}),
    ...(Object.keys(mcpHeaders).length > 0 ? { headers: mcpHeaders } : {}),
    command: mcpCommand,
    args: mcpArgs,
    env: mcpEnv,
    slim,
    webSearch,
  };

  return {
    enabled: true,
    remote,
    ...(baseURL ? { baseURL } : {}),
    ...(cdpURL ? { cdpURL } : {}),
    protocol,
    command,
    port,
    ...(token ? { token } : {}),
    defaults,
    mcp,
  };
}

export function buildObscuraMcpServerConfig(config: ObscuraConfig): Record<string, unknown> | null {
  if (config.mcp.mode === "none") return null;
  if (config.mcp.mode === "remote") {
    if (!config.mcp.remoteURL) return null;
    const headers: Record<string, string> = {};
    const authToken = config.mcp.token ?? config.token;
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (config.mcp.headers) Object.assign(headers, config.mcp.headers);
    return {
      type: "remote",
      url: config.mcp.remoteURL,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  if (config.defaults.storageDir) env.OBSCURA_STORAGE_DIR = config.defaults.storageDir;
  const mcpToken = config.mcp.token ?? config.token;
  if (mcpToken && config.mcp.env.OBSCURA_MCP_TOKEN === undefined) env.OBSCURA_MCP_TOKEN = mcpToken;
  if (config.mcp.webSearch && config.mcp.env.OBSCURA_WEB_SEARCH === undefined) {
    env.OBSCURA_WEB_SEARCH = "keenable";
  }
  for (const [key, value] of Object.entries(config.mcp.env)) env[key] = value;

  const args = [
    config.mcp.command,
    ...globalPreFlags(config.defaults, {}, { includeIdentity: true, includeObeyRobots: false, includeV8Flags: true }),
    "mcp",
    ...(config.mcp.slim ? ["--slim"] : []),
    ...config.mcp.args,
  ];
  for (const dir of config.defaults.fontDirs ?? []) args.push("--font-dir", dir);
  return { type: "local", command: args, environment: env };
}

interface GlobalFlagOptions {
  includeIdentity?: boolean;
  includeObeyRobots?: boolean;
  includeV8Flags?: boolean;
}

function effectiveBool(
  input: Record<string, unknown>,
  key: string,
  fallback: boolean | undefined,
): boolean {
  const value = input[key];
  if (typeof value === "boolean") return value;
  return fallback === true;
}

function effectiveString(
  input: Record<string, unknown>,
  key: string,
  fallback: string | undefined,
): string | undefined {
  const value = input[key];
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return fallback;
}

function globalPreFlags(
  defaults: ObscuraDefaults,
  input: Record<string, unknown>,
  options: GlobalFlagOptions = {},
): string[] {
  const flags: string[] = [];
  const includeIdentity = options.includeIdentity !== false;
  const includeObeyRobots = options.includeObeyRobots !== false;
  const includeV8Flags = options.includeV8Flags !== false;

  if (includeV8Flags) {
    const v8Flags = effectiveString(input, "v8Flags", defaults.v8Flags);
    if (v8Flags) flags.push("--v8-flags", v8Flags);
  }
  if (effectiveBool(input, "verbose", defaults.verbose)) flags.push("--verbose");
  const proxy = effectiveString(input, "proxy", defaults.proxy);
  if (proxy) flags.push("--proxy", proxy);
  if (effectiveBool(input, "stealth", defaults.stealth)) flags.push("--stealth");
  const platform = effectiveString(input, "platform", defaults.platform);
  if (platform && (PLATFORMS as readonly string[]).includes(platform)) flags.push("--platform", platform);
  if (includeObeyRobots && effectiveBool(input, "obeyRobots", defaults.obeyRobots)) flags.push("--obey-robots");
  const userAgent = effectiveString(input, "userAgent", defaults.userAgent);
  if (userAgent) flags.push("--user-agent", userAgent);
  if (includeIdentity) {
    const identity = effectiveString(input, "identity", defaults.identity);
    if (identity) flags.push("--identity", identity);
  }
  if (effectiveBool(input, "allowPrivateNetwork", defaults.allowPrivateNetwork)) {
    flags.push("--allow-private-network");
  }
  return flags;
}

function identityPreFlags(defaults: ObscuraDefaults, input: Record<string, unknown>): string[] {
  const flags: string[] = [];
  if (effectiveBool(input, "verbose", defaults.verbose)) flags.push("--verbose");
  const proxy = effectiveString(input, "proxy", defaults.proxy);
  if (proxy) flags.push("--proxy", proxy);
  if (effectiveBool(input, "stealth", defaults.stealth)) flags.push("--stealth");
  const platform = effectiveString(input, "platform", defaults.platform);
  if (platform && (PLATFORMS as readonly string[]).includes(platform)) flags.push("--platform", platform);
  const userAgent = effectiveString(input, "userAgent", defaults.userAgent);
  if (userAgent) flags.push("--user-agent", userAgent);
  return flags;
}

function effectiveStorageDir(defaults: ObscuraDefaults, input: Record<string, unknown>): string | undefined {
  return effectiveString(input, "storageDir", defaults.storageDir);
}

function effectiveFontDirs(defaults: ObscuraDefaults, input: Record<string, unknown>): string[] {
  const value = input.fontDirs;
  if (Array.isArray(value)) {
    const dirs = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
    if (dirs.length !== value.length) throw new Error("`fontDirs` must contain only non-empty strings.");
    return dirs.map((entry) => entry.trim());
  }
  if (value !== undefined && value !== null) throw new Error("`fontDirs` must be an array of strings.");
  return defaults.fontDirs ?? [];
}

interface CliResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

function toolSignal(context: unknown): AbortSignal | undefined {
  if (typeof context !== "object" || context === null) return undefined;
  const signal = (context as { signal?: unknown }).signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

async function runObscuraCli(
  command: string,
  args: string[],
  options: { stdin?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<CliResult> {
  const { spawn } = await import("node:child_process");
  return await new Promise<CliResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });

    const finish = (result: Omit<CliResult, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      resolve({ ...result, stdout, stderr, timedOut });
    };

    const appendChunk = (current: string, chunk: Buffer): string => {
      if (current.length >= CLI_OUTPUT_LIMIT) return current;
      const piece = chunk.toString("utf8");
      return current + piece.slice(0, CLI_OUTPUT_LIMIT - current.length);
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1000);
    };

    const onAbort = () => killChild();

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, options.timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) killChild();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendChunk(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendChunk(stderr, chunk);
    });
    child.on("error", (error: Error) => {
      finish({ code: null, signal: null, error: error.message });
    });
    child.on("close", (code: number | null, signal: string | null) => {
      finish({ code, signal });
    });

    // A child that exits before consuming stdin can emit EPIPE; without a
    // listener Node treats it as an uncaught stream error.
    child.stdin?.on("error", () => {});
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    else child.stdin?.end();
  });
}

function formatCliContent(tool: string, result: CliResult, label?: string): string {
  const lines: string[] = [`[${tool}]${label ? ` ${label}` : ""}`];
  if (result.timedOut) lines.push("timed out");
  lines.push(
    `exit code: ${result.code === null ? "none" : result.code}${result.signal ? ` (signal ${result.signal})` : ""}`,
  );
  if (result.error) {
    lines.push(`spawn error: ${result.error}`);
    if (/ENOENT/i.test(result.error)) {
      lines.push("Install Obscura or point the `obscura.command` option at its binary.");
    }
  }
  if (result.stdout.trim().length > 0) lines.push("stdout:", result.stdout.trimEnd());
  if (result.stderr.trim().length > 0) lines.push("stderr:", result.stderr.trimEnd());
  if (result.stdout.trim().length === 0 && result.stderr.trim().length === 0 && !result.error) lines.push("(no output)");
  return clipText(lines.join("\n"), TOOL_OUTPUT_LIMIT);
}

const DUMP_FORMATS = ["html", "text", "links", "markdown", "original", "assets", "cookies"] as const;
const WAIT_UNTIL = ["domcontentloaded", "load", "networkidle2", "networkidle0"] as const;
const SCRAPE_FORMATS = ["json", "text"] as const;
const IDENTITY_ACTIONS = ["add", "list", "show", "remove", "profiles"] as const;
const CDP_ACTIONS = ["start", "stop", "status", "restart", "on", "off", "enable", "disable"] as const;

function readNumber(
  input: Record<string, unknown>,
  key: string,
  options: { allowZero?: boolean; integer?: boolean; min?: number; max?: number } = {},
): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`\`${key}\` must be a finite number.`);
  }
  if (options.integer && !Number.isInteger(value)) throw new Error(`\`${key}\` must be an integer.`);
  const minimum = options.min ?? (options.allowZero ? 0 : Number.MIN_VALUE);
  if (!options.allowZero && options.min === undefined && value <= 0) throw new Error(`\`${key}\` must be positive.`);
  if (value < minimum) throw new Error(`\`${key}\` must be at least ${minimum}.`);
  if (options.max !== undefined && value > options.max) throw new Error(`\`${key}\` must be at most ${options.max}.`);
  return value;
}

function readString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`\`${key}\` must be a string.`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireString(input: Record<string, unknown>, key: string): string {
  const value = readString(input, key);
  if (!value) throw new Error(`\`${key}\` is required.`);
  return value;
}

function readEnum<T extends string>(
  input: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`\`${key}\` must be one of ${allowed.join(", ")}.`);
  }
  return value as T;
}

function readStringArray(input: Record<string, unknown>, key: string, required: boolean): string[] {
  const value = input[key];
  if (value === undefined || value === null) {
    if (required) throw new Error(`\`${key}\` is required.`);
    return [];
  }
  if (!Array.isArray(value)) throw new Error(`\`${key}\` must be an array of strings.`);
  const cleaned: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`\`${key}\` must contain only non-empty strings.`);
    }
    cleaned.push(entry.trim());
  }
  if (required && cleaned.length === 0) throw new Error(`\`${key}\` must contain at least one entry.`);
  return cleaned;
}

function hostForUrl(host: string): string {
  const normalized = host.replace(/^\[|\]$/g, "");
  return normalized.includes(":") ? `[${normalized}]` : normalized;
}

function connectHost(host: string): string {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (normalized === "0.0.0.0") return "127.0.0.1";
  if (normalized === "::") return "::1";
  return host.replace(/^\[|\]$/g, "");
}

function endpointFor(host: string, port: number): string {
  return `http://${hostForUrl(host)}:${port}`;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function cdpVersionUrl(endpoint: string): string {
  const trimmed = stripTrailingSlash(endpoint);
  if (/\/json\/version$/i.test(trimmed)) return trimmed;
  return `${trimmed}/json/version`;
}

/** An HTTP response arrived but `/json/version` rejected it, so the port is in use. */
class CdpHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CdpHttpError";
  }
}

async function fetchCdpVersion(endpoint: string, token: string | undefined, timeoutMs = 1500): Promise<unknown> {
  if (/^wss?:\/\//i.test(endpoint)) return { webSocketDebuggerUrl: endpoint };
  const url = cdpVersionUrl(endpoint);
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await response.text();
  if (!response.ok) {
    throw new CdpHttpError(`HTTP ${response.status} ${response.statusText}: ${clipText(text, 500)}`, response.status);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CdpHttpError(`Invalid JSON from ${url}: ${clipText(text, 500)}`, response.status);
  }
}

function extractWebSocketUrl(info: unknown): string | undefined {
  if (!isRecord(info)) return undefined;
  for (const key of ["webSocketDebuggerUrl", "webSocketUrl", "webSocketEndpoint"]) {
    const value = info[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function normalizeWebSocketUrl(url: string): string {
  try {
    const parsed = new URL(url.trim());
    if (parsed.pathname === "" || parsed.pathname === "/") parsed.pathname = "/devtools/browser";
    return parsed.toString();
  } catch {
    return url.trim();
  }
}

function alignWebSocketScheme(wsUrl: string, httpEndpoint: string): string {
  try {
    const ws = new URL(wsUrl);
    const http = new URL(httpEndpoint);
    if (http.protocol === "https:" && ws.protocol === "ws:") ws.protocol = "wss:";
    return ws.toString();
  } catch {
    return wsUrl;
  }
}

interface ManagedChild {
  kill(signal?: NodeJS.Signals): boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", listener: (...args: any[]) => void): unknown;
}

const liveCdpChildren = new Set<ManagedChild>();
let exitCleanupInstalled = false;

function trackCdpChild(child: ManagedChild): void {
  liveCdpChildren.add(child);
  child.once("exit", () => liveCdpChildren.delete(child));
  if (!exitCleanupInstalled) {
    exitCleanupInstalled = true;
    process.once("exit", () => {
      for (const live of liveCdpChildren) {
        try {
          live.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    });
  }
}

async function waitForExit(child: ManagedChild, ms: number): Promise<boolean> {
  if (child.exitCode !== null) return true;
  if (child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(false);
    }, ms);
    child.once("exit", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function stopChild(child: ManagedChild): Promise<void> {
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  if (await waitForExit(child, 3000)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // ignore
  }
  await waitForExit(child, 1000);
}

interface CdpPending {
  resolve: (message: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpEventWaiter {
  method: string;
  sessionId?: string;
  resolve: (params: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CdpConnection {
  key: string;
  ws: CdpWebSocket;
  nextId: number;
  pending: Map<number, CdpPending>;
  events: Array<Record<string, unknown>>;
  waiters: CdpEventWaiter[];
  closed: boolean;
}

interface LocalCdpRuntime {
  child: any | null;
  port: number;
  host: string;
  logs: string[];
  startedAt?: number;
  connection: CdpConnection | null;
  connecting: { key: string; promise: Promise<CdpConnection> } | null;
  /** Bumped whenever the runtime connection is invalidated, so an in-flight connect cannot republish itself. */
  epoch: number;
}

function createObscuraHandlers(config: ObscuraConfig): {
  runtime: LocalCdpRuntime;
  tools: Array<{
    name: string;
    description: string;
    input: Record<string, unknown>;
    execute: (input: unknown, context: unknown) => Promise<{ content: string }>;
  }>;
} {
  const runtime: LocalCdpRuntime = {
    child: null,
    port: config.port,
    host: "127.0.0.1",
    logs: [],
    connection: null,
    connecting: null,
    epoch: 0,
  };

  const appendLog = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length === 0) continue;
      runtime.logs.push(line);
    }
    while (runtime.logs.length > 80) runtime.logs.shift();
  };

  const localEndpoint = (host = runtime.host, port = runtime.port): string => endpointFor(host, port);
  const probeEndpoint = (host = runtime.host, port = runtime.port): string => endpointFor(connectHost(host), port);

  const closeConnection = (error?: Error): void => {
    runtime.epoch += 1;
    const connection = runtime.connection;
    runtime.connection = null;
    runtime.connecting = null;
    if (!connection) return;
    connection.closed = true;
    for (const [id, pending] of connection.pending) {
      clearTimeout(pending.timer);
      connection.pending.delete(id);
      pending.reject(error ?? new Error("CDP connection closed"));
    }
    for (const waiter of connection.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error ?? new Error("CDP connection closed"));
    }
    try {
      connection.ws.close();
    } catch {
      // ignore
    }
  };

  const resolveWsEndpoint = async (): Promise<string> => {
    if (config.cdpURL && /^wss?:\/\//i.test(config.cdpURL)) return normalizeWebSocketUrl(config.cdpURL);
    if (config.cdpURL) {
      const info = await fetchCdpVersion(config.cdpURL, config.token, 2500);
      const wsUrl = extractWebSocketUrl(info);
      if (!wsUrl) {
        throw new Error(`Remote CDP at ${config.cdpURL} did not advertise a webSocketDebuggerUrl.`);
      }
      return normalizeWebSocketUrl(alignWebSocketScheme(wsUrl, config.cdpURL));
    }
    if (config.remote) {
      throw new Error(
        "Remote Obscura is configured without a CDP endpoint. Set `obscura.cdpURL` (or use a CDP `baseURL`) to send raw CDP commands, or use the remote Obscura MCP tools instead.",
      );
    }
    const endpoint = probeEndpoint();
    try {
      const info = await fetchCdpVersion(endpoint, config.token, 2000);
      const wsUrl = extractWebSocketUrl(info);
      if (!wsUrl) throw new Error("CDP did not advertise a webSocketDebuggerUrl");
      return normalizeWebSocketUrl(wsUrl);
    } catch (error) {
      throw new Error(
        `Local Obscura CDP is not reachable at ${endpoint} (${error instanceof Error ? error.message : String(error)}). ` +
          'Start it with `obscura_cdp` action "start" or configure a remote `baseURL`.',
      );
    }
  };

  const handleCdpMessage = (connection: CdpConnection, text: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.id === "number") {
      const pending = connection.pending.get(message.id);
      if (!pending) return;
      connection.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message);
      return;
    }
    if (typeof message.method === "string") {
      const event: Record<string, unknown> = {
        method: message.method,
        ...(message.params !== undefined ? { params: message.params } : {}),
        ...(message.sessionId !== undefined ? { sessionId: message.sessionId } : {}),
      };
      connection.events.push(event);
      while (connection.events.length > 100) connection.events.shift();
      const waiterIndex = connection.waiters.findIndex(
        (waiter) =>
          waiter.method === message.method &&
          (waiter.sessionId === undefined || waiter.sessionId === message.sessionId),
      );
      if (waiterIndex !== -1) {
        const [waiter] = connection.waiters.splice(waiterIndex, 1);
        clearTimeout(waiter!.timer);
        waiter!.resolve(message.params);
      }
    }
  };

  const connectCdp = async (): Promise<CdpConnection> => {
    const wsEndpoint = await resolveWsEndpoint();
    if (runtime.connection && runtime.connection.key === wsEndpoint && runtime.connection.ws.isOpen) {
      return runtime.connection;
    }
    if (runtime.connection) closeConnection();
    if (runtime.connecting && runtime.connecting.key === wsEndpoint) {
      return await runtime.connecting.promise;
    }

    const epoch = runtime.epoch;
    let promise!: Promise<CdpConnection>;
    promise = (async (): Promise<CdpConnection> => {
      const ws = new CdpWebSocket(wsEndpoint, { token: config.token, timeoutMs: 10_000 });
      const connection: CdpConnection = {
        key: wsEndpoint,
        ws,
        nextId: 1,
        pending: new Map(),
        events: [],
        waiters: [],
        closed: false,
      };
      ws.onMessage((text) => handleCdpMessage(connection, text));
      ws.onClose((error) => {
        if (runtime.connection === connection) closeConnection(error);
      });
      try {
        await ws.connect();
      } catch (error) {
        throw new Error(
          `Could not connect to CDP WebSocket at ${wsEndpoint}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (runtime.epoch !== epoch || runtime.connecting?.promise !== promise) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        throw new Error("CDP connection was cancelled before it became ready.");
      }
      runtime.connection = connection;
      return connection;
    })();

    runtime.connecting = { key: wsEndpoint, promise };
    try {
      return await promise;
    } finally {
      if (runtime.connecting?.promise === promise) runtime.connecting = null;
    }
  };

  const sendCdpCommand = async (
    connection: CdpConnection,
    method: string,
    params: Record<string, unknown>,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> => {
    const id = connection.nextId;
    connection.nextId += 1;
    const message: Record<string, unknown> = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new Error(`CDP command \`${method}\` timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      connection.pending.set(id, {
        timer,
        resolve: (response) => resolve(isRecord(response) ? response : { result: response }),
        reject,
      });
      try {
        connection.ws.sendText(JSON.stringify(message));
      } catch (error) {
        connection.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  interface EventWaiterHandle {
    promise: Promise<{ received: boolean; params?: unknown; timedOut?: boolean; error?: string }>;
    cancel: (reason: string) => void;
  }

  const addEventWaiter = (
    connection: CdpConnection,
    method: string,
    timeoutMs: number,
    sessionId?: string,
  ): EventWaiterHandle => {
    let settled = false;
    let resolvePromise!: (value: { received: boolean; params?: unknown; timedOut?: boolean; error?: string }) => void;
    const promise = new Promise<{ received: boolean; params?: unknown; timedOut?: boolean; error?: string }>(
      (resolve) => {
        resolvePromise = resolve;
      },
    );
    const settle = (value: { received: boolean; params?: unknown; timedOut?: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    const waiter: CdpEventWaiter = {
      method,
      ...(sessionId ? { sessionId } : {}),
      resolve: (params) => {
        if (settled) return;
        settled = true;
        clearTimeout(waiter.timer);
        resolvePromise({ received: true, params });
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(waiter.timer);
        resolvePromise({ received: false, error: error.message });
      },
      timer: setTimeout(() => {
        if (settled) return;
        settled = true;
        const index = connection.waiters.indexOf(waiter);
        if (index !== -1) connection.waiters.splice(index, 1);
        resolvePromise({ received: false, timedOut: true });
      }, timeoutMs),
    };
    connection.waiters.push(waiter);
    return {
      promise,
      cancel: (reason) => {
        if (settled) return;
        const index = connection.waiters.indexOf(waiter);
        if (index !== -1) connection.waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        settle({ received: false, error: reason });
      },
    };
  };

  const startLocalCdp = async (input: Record<string, unknown>, portOverride?: number, hostOverride?: string): Promise<string> => {
    let port = portOverride ?? config.port;
    if (portOverride === undefined && input.port !== undefined && input.port !== null) {
      port = readNumber(input, "port", { integer: true, min: 1, max: 65535 })!;
    }
    let host = hostOverride ?? "127.0.0.1";
    if (hostOverride === undefined && input.host !== undefined && input.host !== null) {
      if (typeof input.host !== "string" || input.host.trim().length === 0) {
        throw new Error("`host` must be a non-empty string.");
      }
      host = input.host.trim();
    }
    if (!/^[A-Za-z0-9.:\-[\]]+$/.test(host)) throw new Error("`host` contains invalid characters.");
    if (!isLoopbackHost(host)) {
      if (!config.token) {
        throw new Error("A non-loopback CDP host requires `obscura.token` (passed as OBSCURA_CDP_TOKEN to the local server).");
      }
      if (Buffer.byteLength(config.token, "utf8") < 32) {
        throw new Error("A non-loopback CDP host requires an `obscura.token` of at least 32 bytes.");
      }
    }

    if (runtime.child && runtime.child.exitCode === null && runtime.child.signalCode === null) {
      if (runtime.port !== port) {
        return `[obscura_cdp] Local Obscura CDP is already running on port ${runtime.port} (pid ${runtime.child.pid}). Stop it before starting on port ${port}.`;
      }
      return JSON.stringify(
        {
          action: "already-running",
          managed: true,
          pid: runtime.child.pid,
          port: runtime.port,
          host: runtime.host,
          endpoint: localEndpoint(),
        },
        null,
        2,
      );
    }
    runtime.child = null;

    try {
      const existing = await fetchCdpVersion(probeEndpoint(host, port), config.token, 700);
      runtime.port = port;
      runtime.host = host;
      return JSON.stringify(
        {
          action: "external-server-running",
          managed: false,
          port,
          host,
          endpoint: localEndpoint(host, port),
          info: existing,
          note: "A CDP endpoint is already responding there but was not started by Cardinal; not spawning another server.",
        },
        null,
        2,
      );
    } catch (error) {
      if (error instanceof CdpHttpError) {
        const unauthorized = error.status === 401 || error.status === 403;
        return JSON.stringify(
          {
            action: unauthorized ? "external-server-unauthorized" : "port-in-use",
            managed: false,
            reachable: true,
            ...(unauthorized ? { authorized: false } : {}),
            port,
            host,
            endpoint: localEndpoint(host, port),
            error: error.message,
            note: unauthorized
              ? "A CDP server is already listening there and rejected the request; set `obscura.token` to its token instead of starting another server."
              : "A server responded on that port but did not expose a usable CDP /json/version endpoint; not spawning another server.",
          },
          null,
          2,
        );
      }
      // No HTTP response, so no existing server; safe to start.
    }

    const args = [
      ...globalPreFlags(config.defaults, input, { includeIdentity: true, includeObeyRobots: false, includeV8Flags: true }),
      "serve",
      "--port",
      String(port),
      "--host",
      host,
    ];
    const addServingNumber = (key: string, flag: string, options: { integer?: boolean; allowZero?: boolean; max?: number } = {}): void => {
      const value = readNumber(input, key, options);
      if (value !== undefined) args.push(flag, String(value));
    };
    addServingNumber("workers", "--workers", { integer: true });
    addServingNumber("maxConnections", "--max-connections", { integer: true, allowZero: true });
    const readyFile = readString(input, "readyFile");
    if (readyFile) args.push("--ready-file", readyFile);
    addServingNumber("workerMaxConnections", "--worker-max-connections", { integer: true });
    addServingNumber("workerMaxRss", "--worker-max-rss", { integer: true });
    addServingNumber("workerMaxAge", "--worker-max-age", { integer: true });
    addServingNumber("workerDrainTimeout", "--worker-drain-timeout", { integer: true, allowZero: true });
    for (const dir of effectiveFontDirs(config.defaults, input)) args.push("--font-dir", dir);
    if (input.allowFileAccess === true) args.push("--allow-file-access");
    const storageDir = effectiveStorageDir(config.defaults, input);
    if (storageDir) args.push("--storage-dir", storageDir);
    if (input.quiet === true) args.push("--quiet");

    const { spawn } = await import("node:child_process");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") env[key] = value;
    }
    if (config.token) env.OBSCURA_CDP_TOKEN = config.token;

    const child = spawn(config.command, args, { stdio: ["ignore", "pipe", "pipe"], env });
    let spawnError: string | undefined;
    runtime.logs = [];
    runtime.host = host;
    runtime.port = port;
    child.stdout?.on("data", (chunk: Buffer) => appendLog(chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendLog(chunk));
    child.on("error", (error: Error) => {
      spawnError = error.message;
      appendLog(`spawn error: ${error.message}`);
    });
    runtime.child = child;
    trackCdpChild(child);

    const deadline = Date.now() + 10_000;
    let lastError = "";
    while (Date.now() < deadline) {
      if (spawnError) {
        await stopChild(child);
        runtime.child = null;
        throw new Error(
          `Could not start local Obscura CDP with \`${config.command}\`: ${spawnError}.${
            runtime.logs.length > 0 ? `\nLogs:\n${runtime.logs.slice(-10).join("\n")}` : ""
          }`,
        );
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        runtime.child = null;
        throw new Error(
          `\`${config.command} serve\` exited before CDP became ready (code ${String(child.exitCode)}${child.signalCode ? `, signal ${child.signalCode}` : ""}).` +
            `${runtime.logs.length > 0 ? `\nLogs:\n${runtime.logs.slice(-15).join("\n")}` : ""}`,
        );
      }
      try {
        const info = await fetchCdpVersion(probeEndpoint(host, port), config.token, 500);
        runtime.child = child;
        runtime.startedAt = Date.now();
        return JSON.stringify(
          {
            action: "started",
            managed: true,
            pid: child.pid,
            port,
            host,
            endpoint: localEndpoint(),
            info,
          },
          null,
          2,
        );
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    await stopChild(child);
    runtime.child = null;
    throw new Error(
      `Local Obscura CDP at ${probeEndpoint(host, port)} did not become ready within 10s (${lastError}).` +
        `${runtime.logs.length > 0 ? `\nLogs:\n${runtime.logs.slice(-15).join("\n")}` : ""}`,
    );
  };

  const stopLocalCdp = async (): Promise<string> => {
    closeConnection();
    const child = runtime.child;
    const wasRunning = Boolean(child && child.exitCode === null && child.signalCode === null);
    if (child && wasRunning) {
      await stopChild(child);
      runtime.child = null;
      runtime.startedAt = undefined;
      runtime.logs = [];
      const stoppedPort = runtime.port;
      runtime.port = config.port;
      runtime.host = "127.0.0.1";
      return `[obscura_cdp] Stopped local Obscura CDP (pid ${child.pid}, port ${stoppedPort}).`;
    }
    runtime.child = null;
    runtime.startedAt = undefined;
    runtime.logs = [];
    const previousPort = runtime.port;
    const previousHost = runtime.host;
    runtime.port = config.port;
    runtime.host = "127.0.0.1";
    try {
      const info = await fetchCdpVersion(probeEndpoint(previousHost, previousPort), config.token, 700);
      runtime.port = previousPort;
      runtime.host = previousHost;
      return JSON.stringify(
        {
          action: "not-managed",
          managed: false,
          running: true,
          port: previousPort,
          info,
          note: "A CDP server is responding there, but it was not started by Cardinal; it was left running.",
        },
        null,
        2,
      );
    } catch (error) {
      if (error instanceof CdpHttpError) {
        return JSON.stringify(
          {
            action: "not-managed",
            managed: false,
            reachable: true,
            port: previousPort,
            host: previousHost,
            error: error.message,
            note: "A server is responding there but was not started by Cardinal, so it was left running.",
          },
          null,
          2,
        );
      }
      return "[obscura_cdp] Local Obscura CDP is not running.";
    }
  };

  const statusLocalCdp = async (host = runtime.host, port = runtime.port): Promise<string> => {
    const sameEndpoint = host === runtime.host && port === runtime.port;
    const managed = Boolean(
      sameEndpoint && runtime.child && runtime.child.exitCode === null && runtime.child.signalCode === null,
    );
    let running = false;
    let reachable = false;
    let authorized: boolean | undefined;
    let info: unknown;
    let errorText: string | undefined;
    try {
      info = await fetchCdpVersion(probeEndpoint(host, port), config.token, 1200);
      running = true;
      reachable = true;
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
      if (error instanceof CdpHttpError) {
        reachable = true;
        if (error.status === 401 || error.status === 403) authorized = false;
      }
    }
    return JSON.stringify(
      {
        mode: "local",
        managed,
        running,
        reachable,
        ...(authorized !== undefined ? { authorized } : {}),
        pid: managed ? runtime.child?.pid : undefined,
        port,
        host,
        endpoint: localEndpoint(host, port),
        ...(info !== undefined ? { info } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(managed && runtime.logs.length > 0 ? { logs: runtime.logs.slice(-10) } : {}),
      },
      null,
      2,
    );
  };

  const statusRemoteCdp = async (): Promise<string> => {
    const remoteBase = config.baseURL ?? config.cdpURL ?? config.mcp.remoteURL ?? "the configured remote instance";
    if (!config.cdpURL) {
      return `[obscura_cdp] Remote Obscura is configured at ${remoteBase}, but no CDP endpoint is configured. Set \`obscura.cdpURL\` (or use a CDP \`baseURL\`) to inspect CDP. The remote server lifecycle is managed by you.`;
    }
    if (/^wss?:\/\//i.test(config.cdpURL)) {
      return JSON.stringify(
        {
          mode: "remote",
          managed: false,
          endpoint: config.cdpURL,
          note: "WebSocket CDP endpoint configured; use obscura_cdp_command to test connectivity. The remote server lifecycle is managed by you.",
        },
        null,
        2,
      );
    }
    let running = false;
    let reachable = false;
    let authorized: boolean | undefined;
    let info: unknown;
    let errorText: string | undefined;
    try {
      info = await fetchCdpVersion(config.cdpURL, config.token, 1800);
      running = true;
      reachable = true;
    } catch (error) {
      errorText = error instanceof Error ? error.message : String(error);
      if (error instanceof CdpHttpError) {
        reachable = true;
        if (error.status === 401 || error.status === 403) authorized = false;
      }
    }
    return JSON.stringify(
      {
        mode: "remote",
        managed: false,
        running,
        reachable,
        ...(authorized !== undefined ? { authorized } : {}),
        endpoint: config.cdpURL,
        ...(info !== undefined ? { info } : {}),
        ...(errorText ? { error: errorText } : {}),
        note: "The remote Obscura server lifecycle is left to you (container/VPS).",
      },
      null,
      2,
    );
  };

  const executeFetch = async (rawInput: unknown, context: unknown) => {
    try {
      const input = isRecord(rawInput) ? rawInput : {};
      const url = readString(input, "url") ?? "";
      const file = readString(input, "file") ?? "";
      if ((url.length > 0) === (file.length > 0)) {
        return { content: `[${OBSCURA_FETCH_TOOL}] Provide exactly one of \`url\` or \`file\`.` };
      }
      const dump = readEnum(input, "dump", DUMP_FORMATS);
      const waitUntil = readEnum(input, "waitUntil", WAIT_UNTIL);
      const platform = readEnum(input, "platform", PLATFORMS);
      const evalText = typeof input.eval === "string" ? input.eval : undefined;
      const selector = readString(input, "selector");
      const screenshot = readString(input, "screenshot");
      const output = readString(input, "output");
      const timeout = readNumber(input, "timeout", { integer: true });
      const wait = readNumber(input, "wait", { integer: true, allowZero: true });
      const concurrency = readNumber(input, "concurrency", { integer: true });
      const stdin = typeof input.stdin === "string" ? input.stdin : undefined;

      const args = globalPreFlags(config.defaults, { ...input, platform }, {
        includeIdentity: true,
        includeObeyRobots: true,
        includeV8Flags: true,
      });
      args.push("fetch");
      if (url) args.push(url);
      if (file) args.push("--file", file);
      if (dump) args.push("--dump", dump);
      if (evalText !== undefined && evalText.length > 0) args.push("--eval", evalText);
      if (waitUntil) args.push("--wait-until", waitUntil);
      if (timeout !== undefined) args.push("--timeout", String(timeout));
      if (wait !== undefined) args.push("--wait", String(wait));
      if (selector) args.push("--selector", selector);
      if (screenshot) args.push("--screenshot", screenshot);
      if (output) args.push("--output", output);
      if (concurrency !== undefined) args.push("--concurrency", String(concurrency));
      const storageDir = effectiveStorageDir(config.defaults, input);
      if (storageDir) args.push("--storage-dir", storageDir);
      if (input.quiet === true) args.push("--quiet");

      const runTimeout = Math.min(600_000, Math.max(30_000, ((timeout ?? 30) + (wait ?? 5) + 30) * 1000));
      const result = await runObscuraCli(config.command, args, {
        stdin,
        timeoutMs: runTimeout,
        signal: toolSignal(context),
      });
      return { content: formatCliContent(OBSCURA_FETCH_TOOL, result) };
    } catch (error) {
      return { content: `[${OBSCURA_FETCH_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const executeScrape = async (rawInput: unknown, context: unknown) => {
    try {
      const input = isRecord(rawInput) ? rawInput : {};
      const urls = readStringArray(input, "urls", true);
      const format = readEnum(input, "format", SCRAPE_FORMATS);
      const platform = readEnum(input, "platform", PLATFORMS);
      const evalText = typeof input.eval === "string" ? input.eval : undefined;
      const timeout = readNumber(input, "timeout", { integer: true });
      const concurrency = readNumber(input, "concurrency", { integer: true });

      const args = globalPreFlags(config.defaults, { ...input, platform }, {
        includeIdentity: true,
        includeObeyRobots: true,
        includeV8Flags: true,
      });
      // `scrape` has no storage-directory option; a saved identity carries its
      // own storage dir when the user needs persistent cookies for scraping.
      args.push("scrape", ...urls);
      if (evalText !== undefined && evalText.length > 0) args.push("--eval", evalText);
      if (concurrency !== undefined) args.push("--concurrency", String(concurrency));
      if (format) args.push("--format", format);
      if (timeout !== undefined) args.push("--timeout", String(timeout));
      if (input.quiet === true) args.push("--quiet");

      const runTimeout = Math.min(600_000, Math.max(30_000, ((timeout ?? 60) + 30) * 1000));
      const result = await runObscuraCli(config.command, args, {
        timeoutMs: runTimeout,
        signal: toolSignal(context),
      });
      return { content: formatCliContent(OBSCURA_SCRAPE_TOOL, result) };
    } catch (error) {
      return { content: `[${OBSCURA_SCRAPE_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const executeIdentity = async (rawInput: unknown, context: unknown) => {
    try {
      const input = isRecord(rawInput) ? rawInput : {};
      const action = readEnum(input, "action", IDENTITY_ACTIONS);
      if (!action) return { content: `[${OBSCURA_IDENTITY_TOOL}] \`action\` is required (${IDENTITY_ACTIONS.join(", ")}).` };
      const name = readString(input, "name");
      if (action === "add" || action === "show" || action === "remove") {
        if (!name) return { content: `[${OBSCURA_IDENTITY_TOOL}] \`name\` is required for action \`${action}\`.` };
      }
      const args = identityPreFlags(config.defaults, input);
      args.push("identity", action);
      if (name && action !== "list" && action !== "profiles") args.push(name);
      if (action === "add") {
        if (input.force === true) args.push("--force");
        const profile = readNumber(input, "profile", { integer: true, allowZero: true });
        if (profile !== undefined) args.push("--profile", String(profile));
        const timezone = readString(input, "timezone");
        if (timezone) args.push("--timezone", timezone);
        const geolocation = readString(input, "geolocation");
        if (geolocation) args.push("--geolocation", geolocation);
        const storageDir = effectiveStorageDir(config.defaults, input);
        if (storageDir) args.push("--storage-dir", storageDir);
        const fingerprintSeed = readNumber(input, "fingerprintSeed", { integer: true, allowZero: true });
        if (fingerprintSeed !== undefined) args.push("--fingerprint-seed", String(fingerprintSeed));
      }
      const result = await runObscuraCli(config.command, args, {
        timeoutMs: 60_000,
        signal: toolSignal(context),
      });
      const content = formatCliContent(OBSCURA_IDENTITY_TOOL, result);
      if (result.code !== 0 && /unrecognized subcommand ['"]identity['"]/i.test(result.stderr)) {
        return {
          content:
            `${content}\n\nObscura 0.2.9 or newer is required for \`obscura identity\` subcommands. ` +
            "Upgrade the local `obscura` CLI to use this tool.",
        };
      }
      return { content };
    } catch (error) {
      return { content: `[${OBSCURA_IDENTITY_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const executeCdp = async (rawInput: unknown, context: unknown) => {
    try {
      const input = isRecord(rawInput) ? rawInput : {};
      const action = readEnum(input, "action", ["start", "stop", "status", "restart", "on", "off", "enable", "disable"] as const);
      if (!action) return { content: `[${OBSCURA_CDP_TOOL}] \`action\` is required (${CDP_ACTIONS.join(", ")}).` };
      const normalizedAction =
        action === "on" || action === "enable"
          ? "start"
          : action === "off" || action === "disable"
            ? "stop"
            : action;

      if (config.cdpURL) {
        if (normalizedAction === "status") return { content: await statusRemoteCdp() };
        const remoteBase = config.cdpURL ?? config.baseURL ?? config.mcp.remoteURL ?? "the configured remote instance";
        return {
          content:
            `[${OBSCURA_CDP_TOOL}] Remote Obscura is configured at ${remoteBase}. Cardinal does not start or stop remote instances; ` +
            'keep the Obscura server running in your container/VPS and use action "status" to check it.',
        };
      }
      if (config.remote) {
        return {
          content:
            `[${OBSCURA_CDP_TOOL}] Remote Obscura is configured at ${config.baseURL ?? config.mcp.remoteURL ?? "the configured remote instance"}, ` +
            'but no CDP endpoint is set. Add `obscura.cdpURL` (or use a CDP `baseURL`) to manage or probe CDP, or keep using the remote Obscura MCP tools.',
        };
      }

      if (normalizedAction === "status") {
        const port = input.port !== undefined && input.port !== null
          ? readNumber(input, "port", { integer: true, min: 1, max: 65535 })
          : undefined;
        const host = typeof input.host === "string" && input.host.trim().length > 0 ? input.host.trim() : undefined;
        return { content: await statusLocalCdp(host, port) };
      }
      if (normalizedAction === "stop") return { content: await stopLocalCdp() };
      if (normalizedAction === "restart") {
        const previousPort = runtime.port;
        const previousHost = runtime.host;
        await stopLocalCdp();
        const port = input.port !== undefined && input.port !== null
          ? readNumber(input, "port", { integer: true, min: 1, max: 65535 })
          : previousPort;
        const host = typeof input.host === "string" && input.host.trim().length > 0 ? input.host.trim() : previousHost;
        return { content: await startLocalCdp(input, port ?? config.port, host) };
      }
      return { content: await startLocalCdp(input) };
    } catch (error) {
      return { content: `[${OBSCURA_CDP_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const executeCdpCommand = async (rawInput: unknown, context: unknown) => {
    try {
      const input = isRecord(rawInput) ? rawInput : {};
      const method = readString(input, "method");
      if (!method) return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] \`method\` is required.` };
      let params: Record<string, unknown> = {};
      if (input.params !== undefined && input.params !== null) {
        if (!isRecord(input.params)) return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] \`params\` must be an object.` };
        params = input.params;
      }
      const sessionId = readString(input, "sessionId");
      const timeoutSeconds = Math.min(120, readNumber(input, "timeout") ?? 60);
      const timeoutMs = timeoutSeconds * 1000;
      const waitForEvent = readString(input, "waitForEvent");
      const includeEvents = input.includeEvents === true;

      const signal = toolSignal(context);
      if (signal?.aborted) return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] Cancelled before connecting.` };

      const connection = await connectCdp();
      const onAbort = () => closeConnection(new Error("CDP command cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (signal?.aborted) return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] Cancelled before sending the command.` };
        const eventWait = waitForEvent ? addEventWaiter(connection, waitForEvent, timeoutMs, sessionId) : undefined;
        let response: Record<string, unknown>;
        try {
          response = await sendCdpCommand(connection, method, params, sessionId, timeoutMs);
        } catch (error) {
          eventWait?.cancel("CDP command failed");
          closeConnection(error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
        if (isRecord(response.error)) {
          eventWait?.cancel("CDP command returned an error");
          const errorCode = response.error.code;
          const errorMessage = typeof response.error.message === "string" ? response.error.message : "unknown error";
          return {
            content: `[${OBSCURA_CDP_COMMAND_TOOL}] CDP error: ${errorMessage} (code ${errorCode === undefined ? "unknown" : String(errorCode)})`,
          };
        }
        const eventResult = eventWait ? await eventWait.promise : undefined;
        if (signal?.aborted) return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] Cancelled.` };
        const parts: string[] = [`[${OBSCURA_CDP_COMMAND_TOOL}] ${method}`, "CDP result:", JSON.stringify(response.result ?? null, null, 2)];
        if (eventResult) {
          if (eventResult.received) {
            parts.push(`Event ${waitForEvent}:`, JSON.stringify(eventResult.params ?? null, null, 2));
          } else if (eventResult.timedOut) {
            parts.push(`Event ${waitForEvent}: timed out`);
          } else {
            parts.push(`Event ${waitForEvent}: ${eventResult.error ?? "not received"}`);
          }
        }
        if (includeEvents) {
          parts.push("Events:", JSON.stringify(connection.events.slice(-50), null, 2));
        }
        return { content: clipText(parts.join("\n"), TOOL_OUTPUT_LIMIT) };
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      return { content: `[${OBSCURA_CDP_COMMAND_TOOL}] ${error instanceof Error ? error.message : String(error)}` };
    }
  };

  const globalProperties = {
    stealth: { type: "boolean", description: "Override stealth mode for this call (false omits --stealth)." },
    proxy: { type: "string", description: "Override proxy URL (--proxy)." },
    userAgent: { type: "string", description: "Override User-Agent string (--user-agent)." },
    platform: { type: "string", enum: [...PLATFORMS], description: "Override platform fingerprint (--platform)." },
    obeyRobots: { type: "boolean", description: "Override robots.txt obedience (--obey-robots)." },
    allowPrivateNetwork: { type: "boolean", description: "Allow private network targets (--allow-private-network)." },
    storageDir: { type: "string", description: "Override storage directory (--storage-dir)." },
    identity: { type: "string", description: "Override browser identity (--identity)." },
    v8Flags: { type: "string", description: "Override V8 flags (--v8-flags)." },
    verbose: { type: "boolean", description: "Enable verbose logging (--verbose)." },
  };

  const tools = [
    {
      name: OBSCURA_FETCH_TOOL,
      description:
        "Fetch and render a URL (or URLs from a batch file) with Obscura's browser engine via the local `obscura` CLI. Supports dump formats, JS eval, wait conditions, selectors, screenshots, output paths, concurrency, stdin for `file: \"-\"`, quiet mode, and per-call overrides for stealth/proxy/user-agent/platform/robots/private-network/storage/identity/V8/verbose. Use Obscura MCP browser tools for interactive multi-step sessions.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: "string", description: "URL to fetch. Mutually exclusive with `file`." },
          file: { type: "string", description: "Path to a file of URLs, or `-` for stdin. Mutually exclusive with `url`." },
          stdin: { type: "string", description: "Text piped to the child's stdin (with `file: \"-\"`)." },
          dump: { type: "string", enum: [...DUMP_FORMATS], description: "Extraction/output format (--dump)." },
          eval: { type: "string", description: "JavaScript expression to evaluate (--eval)." },
          waitUntil: { type: "string", enum: [...WAIT_UNTIL], description: "Navigation wait condition (--wait-until)." },
          timeout: { type: "integer", description: "Navigation timeout in seconds (--timeout)." },
          wait: { type: "integer", description: "Extra wait in seconds after load (--wait)." },
          selector: { type: "string", description: "CSS selector to wait for/limit output (--selector)." },
          screenshot: { type: "string", description: "Screenshot output path (--screenshot)." },
          output: { type: "string", description: "Output file path (--output)." },
          concurrency: { type: "integer", description: "Batch fetch concurrency (--concurrency)." },
          quiet: { type: "boolean", description: "Suppress non-result logs (--quiet)." },
          ...globalProperties,
        },
      },
      execute: executeFetch,
    },
    {
      name: OBSCURA_SCRAPE_TOOL,
      description:
        "Batch scrape one or more URLs with Obscura's `obscura scrape` CLI. Runs multiple pages concurrently, optionally evaluates JavaScript, and returns JSON or text. Supports global overrides for stealth/proxy/user-agent/platform/robots/private-network/identity/V8/verbose and quiet mode.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          urls: { type: "array", items: { type: "string" }, minItems: 1, description: "URLs to scrape." },
          eval: { type: "string", description: "JavaScript expression to evaluate on each page (--eval)." },
          concurrency: { type: "integer", description: "Concurrent page count (--concurrency)." },
          format: { type: "string", enum: [...SCRAPE_FORMATS], description: "Output format (--format)." },
          timeout: { type: "integer", description: "Per-page timeout in seconds (--timeout)." },
          quiet: { type: "boolean", description: "Suppress non-result logs (--quiet)." },
          ...globalProperties,
        },
        required: ["urls"],
      },
      execute: executeScrape,
    },
    {
      name: OBSCURA_IDENTITY_TOOL,
      description:
        "Manage persistent Obscura browser identities with `obscura identity add|list|show|remove|profiles`. Add identities with fingerprint profile, timezone, geolocation, storage directory, fingerprint seed and force overwrite. Supports global overrides for stealth/proxy/user-agent/platform/verbose.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: [...IDENTITY_ACTIONS], description: "Identity action." },
          name: { type: "string", description: "Identity name (required for add/show/remove)." },
          force: { type: "boolean", description: "Overwrite existing identity on add (--force)." },
          profile: { type: "integer", description: "Fingerprint profile index on add (--profile)." },
          timezone: { type: "string", description: "IANA timezone on add (--timezone)." },
          geolocation: { type: "string", description: "Latitude,longitude on add (--geolocation)." },
          storageDir: { type: "string", description: "Identity storage directory on add (--storage-dir)." },
          fingerprintSeed: { type: "integer", description: "Fingerprint seed on add (--fingerprint-seed)." },
          stealth: { type: "boolean", description: "Override stealth mode." },
          proxy: { type: "string", description: "Override proxy URL." },
          userAgent: { type: "string", description: "Override User-Agent." },
          platform: { type: "string", enum: [...PLATFORMS], description: "Override platform fingerprint." },
          verbose: { type: "boolean", description: "Enable verbose logging." },
        },
        required: ["action"],
      },
      execute: executeIdentity,
    },
    {
      name: OBSCURA_CDP_TOOL,
      description:
        "Turn the local Obscura CDP server on/off or inspect it: start (aliases on, enable), stop (aliases off, disable), restart, and status. Start/restart run `obscura serve` and wait for its /json/version endpoint; status probes the endpoint and reports managed/running/authorized state and logs. Supports serve options (port, host, workers, maxConnections, readyFile, workerMaxConnections, workerMaxRss, workerMaxAge, workerDrainTimeout, fontDirs, allowFileAccess, quiet) and global overrides. When a remote cdpURL is configured, Cardinal does not manage the remote server: start/stop/restart explain that lifecycle is left to the user, and status probes the configured remote CDP endpoint.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: [...CDP_ACTIONS], description: "start | on | enable | stop | off | disable | status | restart." },
          port: { type: "integer", description: "Local serve port (1..65535, default config port 9222)." },
          host: { type: "string", description: "Bind host (default 127.0.0.1; non-loopback needs obscura.token)." },
          workers: { type: "integer", description: "Worker count (--workers)." },
          maxConnections: { type: "integer", description: "Max connections per worker (--max-connections, 0 refuses new connections)." },
          readyFile: { type: "string", description: "Readiness file path (--ready-file)." },
          workerMaxConnections: { type: "integer", description: "Per-worker max connections (--worker-max-connections)." },
          workerMaxRss: { type: "integer", description: "Worker RSS limit in megabytes (--worker-max-rss)." },
          workerMaxAge: { type: "integer", description: "Worker max age in seconds (--worker-max-age)." },
          workerDrainTimeout: { type: "integer", description: "Worker drain timeout in seconds (--worker-drain-timeout)." },
          fontDirs: { type: "array", items: { type: "string" }, description: "Font directories (repeat --font-dir)." },
          allowFileAccess: { type: "boolean", description: "Allow file access (--allow-file-access)." },
          quiet: { type: "boolean", description: "Suppress logs (--quiet)." },
          ...globalProperties,
        },
        required: ["action"],
      },
      execute: executeCdp,
    },
    {
      name: OBSCURA_CDP_COMMAND_TOOL,
      description:
        "Send raw Chrome DevTools Protocol commands over a persistent Obscura CDP WebSocket. Provide method, params object, optional sessionId, timeout seconds (default 60, max 120), optional waitForEvent (registers before sending and waits for that event), and includeEvents. Remote WebSocket endpoints use obscura.token as a bearer token. Typical flow: Target.createTarget, Target.attachToTarget with flatten:true, then pass the returned sessionId to Page.enable/Runtime.enable/Page.navigate/Runtime.evaluate; Target.getTargets/activateTarget/closeTarget manage pages. Use obscura_cdp action start first for local mode.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          method: { type: "string", description: "CDP method, e.g. Target.getTargets or Runtime.evaluate." },
          params: { type: "object", additionalProperties: true, description: "CDP parameters object." },
          sessionId: { type: "string", description: "CDP flattened session id for page-level commands." },
          timeout: { type: "number", description: "Command timeout in seconds (default 60, max 120)." },
          waitForEvent: { type: "string", description: "CDP event method to wait for after sending." },
          includeEvents: { type: "boolean", description: "Include recent CDP events in result." },
        },
        required: ["method"],
      },
      execute: executeCdpCommand,
    },
  ];

  return { runtime, tools };
}

export async function registerObscuraIntegration(ctx: ObscuraContext, config: ObscuraConfig): Promise<void> {
  const { tools } = createObscuraHandlers(config);
  await ctx.tool.transform((editor) => {
    for (const tool of tools) {
      editor.add({
        name: tool.name,
        description: tool.description,
        input: tool.input,
        execute: async (input: any, context: any) => await tool.execute(input, context),
      });
    }
  });

  const serverConfig = buildObscuraMcpServerConfig(config);
  if (serverConfig && config.mcp.mode !== "none" && ctx.mcp) {
    try {
      await ctx.mcp.transform((editor) => {
        editor.set("obscura", serverConfig as any);
      });
    } catch (error) {
      console.warn(
        `[Obscura]: Could not register MCP server (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
}
