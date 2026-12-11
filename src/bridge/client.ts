import net from "node:net";

export interface BridgeErrorPayload {
  code: string;
  detail: string;
}

export interface BridgeEnvelope<T = unknown> {
  ok: boolean;
  result?: T;
  error?: BridgeErrorPayload | string;
  id?: string;
  frame?: number;
  playbackFrame?: number;
  structureVersion?: number;
}

export interface BridgeVersionInfo {
  protocolVersion: number;
  editorVersion: string;
  methods: string[];
}

export interface BridgePathsInfo {
  settings: string;
  log: string;
  temp: string;
  cache: string;
  projects: string;
}

export class BridgeError extends Error {
  readonly code?: string;
  readonly method: string;
  readonly envelope?: BridgeEnvelope;

  constructor(method: string, message: string, code?: string, envelope?: BridgeEnvelope) {
    super(message);
    this.name = "BridgeError";
    this.method = method;
    this.code = code;
    this.envelope = envelope;
  }
}

interface PendingRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs: number;
  resolve: (env: BridgeEnvelope<unknown>) => void;
  reject: (err: Error) => void;
}

export interface BridgeClientOptions {
  port?: number;
  defaultTimeoutMs?: number;
  connectRetryMaxMs?: number;
}

/**
 * Standalone localhost-only TCP JSON-lines client for TiXL's Debug Bridge.
 * - Strictly localhost (127.0.0.1).
 * - Strict sequential FIFO queue: one request in flight at a time, matched by `id`.
 * - Startup/reconnect retry with exponential backoff.
 * - Timeout messages explain that TiXL may be minimized or blocked by a modal dialog.
 */
const FORBIDDEN_METHODS = new Set([
  "shutdown",
  "stallMainThread",
  "runBenchmark",
  "syncSkillQuest",
  "releaseGpuResources",
  "setFrameLatency",
  "setVSync",
]);

const BOOTSTRAP_METHODS = new Set([
  "getVersion",
  "getPaths",
  "ping",
  "setAgentState",
  "getLogTail",
]);

export class TixlBridgeClient {
  readonly host = "127.0.0.1" as const;
  readonly port: number;
  readonly defaultTimeoutMs: number;
  readonly connectRetryMaxMs: number;

  private socket: net.Socket | null = null;
  private buffer = "";
  private nextId = 1;
  private queue: PendingRequest[] = [];
  private active: {
    req: PendingRequest;
    timer: NodeJS.Timeout;
  } | null = null;
  private connectingPromise: Promise<void> | null = null;

  private cachedVersion: BridgeVersionInfo | null = null;
  private cachedMethods: Set<string> = new Set();
  private cachedPaths: BridgePathsInfo | null = null;
  private lastSeenLogSeq: number | null = null;
  private initialized = false;
  private initPromise: Promise<{ version: BridgeVersionInfo; paths: BridgePathsInfo }> | null = null;

  constructor(options: BridgeClientOptions = {}) {
    const envPort = process.env.TIXL_BRIDGE_PORT ? Number(process.env.TIXL_BRIDGE_PORT) : undefined;
    this.port = options.port ?? (Number.isFinite(envPort) ? envPort! : 9042);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 15_000;
    this.connectRetryMaxMs = options.connectRetryMaxMs ?? 25_000;
  }

  get versionInfo(): BridgeVersionInfo | null {
    return this.cachedVersion;
  }

  get pathsInfo(): BridgePathsInfo | null {
    return this.cachedPaths;
  }

  get methods(): ReadonlySet<string> {
    return this.cachedMethods;
  }

  private lazyMode = false;

  enableLazyMode(): void {
    this.lazyMode = true;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  hasMethod(method: string): boolean {
    if (FORBIDDEN_METHODS.has(method)) return false;
    if (!this.initialized && this.lazyMode) return true;
    return this.cachedMethods.has(method);
  }

  getLastSeenLogSeq(): number | null {
    return this.lastSeenLogSeq;
  }

  setLastSeenLogSeq(seq: number): void {
    if (this.lastSeenLogSeq === null || seq > this.lastSeenLogSeq) {
      this.lastSeenLogSeq = seq;
    }
  }

  /**
   * Connect to 127.0.0.1:port with exponential backoff up to connectRetryMaxMs.
   */
  async connectWithRetry(maxWaitMs = this.connectRetryMaxMs): Promise<void> {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return;
    }
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.connectingPromise = (async () => {
      const deadline = Date.now() + maxWaitMs;
      let delayMs = 250;
      let lastErr: Error | null = null;

      while (true) {
        try {
          await this.openSocketOnce(3_000);
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (Date.now() >= deadline) {
            throw new BridgeError(
              "connect",
              `Could not connect to TiXL Debug Bridge at ${this.host}:${this.port} after ${Math.round(maxWaitMs / 1000)}s (${lastErr.message}). Ensure TiXL is running with --debug-server ${this.port} or Settings -> Diagnostics -> Debug Bridge enabled.`
            );
          }
          await sleep(Math.min(delayMs, Math.max(50, deadline - Date.now())));
          delayMs = Math.min(delayMs * 1.7, 2_000);
        }
      }
    })();

    try {
      await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  private openSocketOnce(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(new Error(`TCP connect timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      sock.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.setNoDelay(true);
        this.attachSocket(sock);
        resolve();
      });

      sock.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        reject(err);
      });
    });
  }

  private attachSocket(sock: net.Socket): void {
    this.socket = sock;
    this.buffer = "";

    sock.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let nlIdx: number;
      while ((nlIdx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, nlIdx).trim();
        this.buffer = this.buffer.slice(nlIdx + 1);
        if (line.length > 0) {
          this.handleLine(line);
        }
      }
    });

    sock.on("error", (err) => {
      this.failActiveAndReset(
        new BridgeError(
          this.active?.req.method ?? "socket",
          `TiXL bridge socket error: ${err.message}`
        )
      );
    });

    sock.on("close", () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      if (this.active) {
        this.failActiveAndReset(
          new BridgeError(
            this.active.req.method,
            "TiXL bridge connection closed while waiting for response."
          )
        );
      }
    });
  }

  private handleLine(line: string): void {
    let parsed: BridgeEnvelope<unknown>;
    try {
      parsed = JSON.parse(line) as BridgeEnvelope<unknown>;
    } catch {
      this.failActiveAndReset(
        new BridgeError(
          this.active?.req.method ?? "parse",
          `Malformed JSON from TiXL bridge: ${line.slice(0, 200)}`
        )
      );
      return;
    }

    if (!this.active) {
      return;
    }

    const { req, timer } = this.active;
    if (parsed.id !== undefined && String(parsed.id) !== req.id) {
      // Strictly match responses by id; ignore any stray mismatched frame.
      return;
    }

    clearTimeout(timer);
    this.active = null;
    req.resolve(parsed);
    void this.pumpQueue();
  }

  private failActiveAndReset(err: Error): void {
    if (this.active) {
      const { req, timer } = this.active;
      clearTimeout(timer);
      this.active = null;
      req.reject(err);
    }
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
    this.buffer = "";
    // Drain next queued request (it will reconnect on demand).
    if (this.queue.length > 0) {
      void this.pumpQueue();
    }
  }

  /**
   * Send a single JSON-lines request and return the full bridge envelope.
   */
  callRaw<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<BridgeEnvelope<T>> {
    if (FORBIDDEN_METHODS.has(method)) {
      return Promise.reject(
        new BridgeError(method, `Bridge method "${method}" is forbidden by MCP guardrails.`, "FORBIDDEN")
      );
    }
    return new Promise<BridgeEnvelope<T>>((resolve, reject) => {
      const id = String(this.nextId++);
      this.queue.push({
        id,
        method,
        params,
        timeoutMs,
        resolve: resolve as (env: BridgeEnvelope<unknown>) => void,
        reject,
      });
      void this.pumpQueue();
    });
  }

  /**
   * Send a request and throw BridgeError if ok === false.
   */
  async call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.defaultTimeoutMs
  ): Promise<{ result: T; envelope: BridgeEnvelope<T> }> {
    if (!BOOTSTRAP_METHODS.has(method)) {
      await this.ensureMethodSupported(method);
    }
    const envelope = await this.callRaw<T>(method, params, timeoutMs);
    if (!envelope.ok) {
      let code: string | undefined;
      let msg: string;
      if (envelope.error && typeof envelope.error === "object") {
        code = envelope.error.code;
        msg = envelope.error.detail || `TiXL bridge method "${method}" failed (${code})`;
      } else if (typeof envelope.error === "string") {
        msg = envelope.error;
      } else {
        msg = `TiXL bridge method "${method}" failed`;
      }
      throw new BridgeError(method, msg, code, envelope);
    }
    return { result: envelope.result as T, envelope };
  }

  private async pumpQueue(): Promise<void> {
    if (this.active || this.queue.length === 0) {
      return;
    }

    const req = this.queue.shift()!;
    try {
      await this.connectWithRetry();
    } catch (err) {
      req.reject(err instanceof Error ? err : new Error(String(err)));
      if (this.queue.length > 0) {
        void this.pumpQueue();
      }
      return;
    }

    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      req.reject(new BridgeError(req.method, "TiXL bridge socket is not writable."));
      if (this.queue.length > 0) {
        void this.pumpQueue();
      }
      return;
    }

    const payload: Record<string, unknown> = {
      ...(req.params ?? {}),
      id: req.id,
      method: req.method,
    };

    const timer = setTimeout(() => {
      this.failActiveAndReset(
        new BridgeError(
          req.method,
          `TiXL bridge request "${req.method}" timed out after ${req.timeoutMs}ms. TiXL may be minimized, busy compiling, or blocked by an open modal dialog.`
        )
      );
    }, req.timeoutMs);

    this.active = { req, timer };

    try {
      this.socket.write(JSON.stringify(payload) + "\n");
    } catch (err) {
      this.failActiveAndReset(
        new BridgeError(
          req.method,
          `Failed to write request "${req.method}": ${err instanceof Error ? err.message : String(err)}`
        )
      );
    }
  }

  /**
   * Initialize cached version/methods and paths from a live TiXL instance.
   * Pass `maxWaitMs` (e.g. 1500ms) for a non-blocking startup probe in Claude Code.
   */
  async initialize(
    maxWaitMs = this.connectRetryMaxMs
  ): Promise<{ version: BridgeVersionInfo; paths: BridgePathsInfo }> {
    if (this.initialized && this.cachedVersion && this.cachedPaths) {
      return { version: this.cachedVersion, paths: this.cachedPaths };
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      await this.connectWithRetry(maxWaitMs);
      const { result: version } = await this.call<BridgeVersionInfo>("getVersion");
      this.cachedVersion = version;
      this.cachedMethods = new Set(version.methods ?? []);

      const { result: paths } = await this.call<BridgePathsInfo>("getPaths");
      this.cachedPaths = paths;
      this.initialized = true;

      // Seed lastSeenLogSeq so Step 4 automatic log checks start cleanly from now.
      if (this.hasMethod("getLogTail")) {
        try {
          const { result: log } = await this.call<{ latestSeq?: number }>("getLogTail", {
            minLevel: "warning",
          });
          if (typeof log?.latestSeq === "number") {
            this.setLastSeenLogSeq(log.latestSeq);
          }
        } catch {
          // Non-fatal during init
        }
      }

      return { version, paths };
    })();

    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  /**
   * Ensure live bridge capabilities have been fetched (for lazy connection when TiXL starts after Claude Code),
   * and verify the requested bridge method is advertised in getVersion().methods.
   */
  async ensureMethodSupported(method: string): Promise<void> {
    if (!this.initialized) {
      await this.initialize();
    }
    if (!this.cachedMethods.has(method)) {
      throw new BridgeError(
        method,
        `TiXL ${this.cachedVersion?.editorVersion ?? ""} Debug Bridge does not advertise method "${method}" in getVersion().methods.`,
        "UNSUPPORTED_METHOD"
      );
    }
  }

  async setAgentState(state: "busy" | "ready" | "", note?: string): Promise<void> {
    if (!this.hasMethod("setAgentState")) return;
    try {
      const params: Record<string, unknown> = { state };
      if (note !== undefined) params.note = note;
      await this.callRaw("setAgentState", params, 3_000);
    } catch {
      // Best-effort status indicator; never break tool execution.
    }
  }

  async withAgentBusy<T>(
    busyLabel: string,
    readyLabel: string | ((value: T) => string),
    fn: () => Promise<T>
  ): Promise<T> {
    await this.setAgentState("busy", busyLabel);
    try {
      const value = await fn();
      const doneNote = typeof readyLabel === "function" ? readyLabel(value) : readyLabel;
      await this.setAgentState("ready", doneNote);
      return value;
    } catch (err) {
      const shortErr = err instanceof Error ? err.message.slice(0, 80) : "error";
      await this.setAgentState("ready", `Failed: ${shortErr}`);
      throw err;
    }
  }

  close(): void {
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active = null;
    }
    this.queue = [];
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
