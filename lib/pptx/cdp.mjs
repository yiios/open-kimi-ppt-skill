import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawn } from "node:child_process";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export class ChromiumNotFoundError extends Error {
  constructor(message) {
    super(
      message ||
        "No Chromium/Chrome/Edge browser found. Install Google Chrome, Chromium, or Microsoft Edge, or set CHROME_PATH / AGENT_BROWSER_CDP.",
    );
    this.name = "ChromiumNotFoundError";
    this.code = "CHROMIUM_NOT_FOUND";
  }
}

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || "").toLowerCase());
}

/**
 * Strip proxy environment variables when talking to loopback 127.0.0.1 / localhost
 * while ensuring NO_PROXY includes loopback addresses.
 */
export function buildLoopbackSafeEnv(baseEnv = process.env, { stripProxy = false } = {}) {
  const env = { ...baseEnv };
  if (stripProxy) {
    for (const key of [
      "http_proxy",
      "https_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "all_proxy",
      "ALL_PROXY",
      "socks5_proxy",
      "SOCKS5_PROXY",
    ]) {
      delete env[key];
    }
  }
  const existing = env.NO_PROXY || env.no_proxy || "";
  const parts = new Set(
    existing
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
  parts.add("127.0.0.1");
  parts.add("localhost");
  parts.add("::1");
  const joined = [...parts].join(",");
  env.NO_PROXY = joined;
  env.no_proxy = joined;
  return env;
}

function findInPath(names) {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function findPlaywrightChromium(cacheDirs, subPaths) {
  for (const cacheDir of cacheDirs) {
    if (!cacheDir || !existsSync(cacheDir)) continue;
    let entries = [];
    try {
      entries = readdirSync(cacheDir)
        .filter((name) => name.startsWith("chromium-"))
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      for (const sub of subPaths) {
        const candidate = join(cacheDir, entry, ...sub);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function findBrowserExecutable(options = {}) {
  const explicitCandidates = [
    options.executablePath,
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
  ].filter(Boolean);

  for (const candidate of explicitCandidates) {
    const resolved = resolve(candidate);
    if (existsSync(resolved)) return resolved;
  }

  const home = homedir();
  const platform = process.platform;

  if (platform === "darwin") {
    const macPaths = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
      join(home, "Applications", "Chromium.app", "Contents", "MacOS", "Chromium"),
      join(home, "Applications", "Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
    ];
    for (const p of macPaths) {
      if (existsSync(p)) return p;
    }
    const pw = findPlaywrightChromium(
      [join(home, "Library", "Caches", "ms-playwright")],
      [
        ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
        ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
        ["chrome-mac", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
      ],
    );
    if (pw) return pw;
    return findInPath(["google-chrome", "chromium", "chromium-browser"]);
  }

  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const winPaths = [
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(localAppData, "Chromium", "Application", "chrome.exe"),
    ];
    for (const p of winPaths) {
      if (existsSync(p)) return p;
    }
    const pw = findPlaywrightChromium(
      [join(localAppData, "ms-playwright")],
      [["chrome-win", "chrome.exe"], ["chrome-win64", "chrome.exe"]],
    );
    if (pw) return pw;
    return findInPath(["chrome.exe", "msedge.exe", "chromium.exe"]);
  }

  // Linux / BSD
  const pathHit = findInPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "microsoft-edge-stable",
    "brave-browser",
  ]);
  if (pathHit) return pathHit;

  const linuxPaths = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/microsoft-edge",
    "/usr/bin/brave-browser",
  ];
  for (const p of linuxPaths) {
    if (existsSync(p)) return p;
  }
  return findPlaywrightChromium(
    [join(home, ".cache", "ms-playwright")],
    [["chrome-linux", "chrome"], ["chrome-linux64", "chrome"]],
  );
}

/**
 * Direct HTTP GET JSON via node:http (never routed through HTTP_PROXY/HTTPS_PROXY).
 */
export function httpGetJson(rawUrl, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") {
      reject(new Error(`Unsupported CDP HTTP protocol: ${parsed.protocol}`));
      return;
    }
    const req = http.request(
      {
        host: parsed.hostname,
        port: Number(parsed.port || 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        agent: false,
        headers: { Host: parsed.host, Accept: "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode} from ${rawUrl}: ${body.slice(0, 300)}`));
            return;
          }
          try {
            resolvePromise(JSON.parse(body));
          } catch (err) {
            reject(new Error(`Invalid JSON from ${rawUrl}: ${err.message}`));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms requesting ${rawUrl}`));
    });
    req.on("error", reject);
    req.end();
  });
}

function encodeClientFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer);
  const len = payload.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  const mask = randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;

  for (let i = 0; i < len; i += 1) {
    frame[offset + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Minimal pure-JS RFC 6455 WebSocket client over node:http (Node 18+ compatible,
 * completely bypasses HTTP_PROXY / HTTPS_PROXY for local CDP sockets).
 */
export class CdpWebSocket {
  constructor(socket, head) {
    this.socket = socket;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragChunks = [];
    this._onMessage = null;
    this._onClose = null;
    this._onError = null;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("error", (err) => {
      if (this._onError) this._onError(err);
    });
    socket.on("close", () => {
      if (!this.closed) {
        this.closed = true;
        if (this._onClose) this._onClose();
      }
    });

    if (head && head.length > 0) {
      this._onData(head);
    }
  }

  static connect(wsUrl, { timeoutMs = 15000 } = {}) {
    return new Promise((resolvePromise, reject) => {
      const parsed = new URL(wsUrl);
      if (parsed.protocol !== "ws:") {
        reject(new Error(`Only ws:// CDP endpoints are supported (got ${wsUrl})`));
        return;
      }
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${key}${WS_GUID}`)
        .digest("base64");

      const host = parsed.hostname;
      const port = Number(parsed.port || 80);

      // Direct node:http request never honors HTTP_PROXY/HTTPS_PROXY.
      const req = http.request({
        host: isLoopbackHost(host) && host === "localhost" ? "127.0.0.1" : host,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        agent: false,
        headers: {
          Host: parsed.host,
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
      });

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(err);
      };

      const timer = setTimeout(() => {
        fail(new Error(`CDP WebSocket handshake timed out after ${timeoutMs}ms (${wsUrl})`));
      }, timeoutMs);

      req.on("error", (err) => {
        clearTimeout(timer);
        fail(err);
      });

      req.on("response", (res) => {
        clearTimeout(timer);
        fail(new Error(`Unexpected HTTP ${res.statusCode} instead of WebSocket upgrade from ${wsUrl}`));
      });

      req.on("upgrade", (res, socket, head) => {
        clearTimeout(timer);
        if (settled) {
          socket.destroy();
          return;
        }
        const accept = res.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          socket.destroy();
          fail(new Error(`Invalid Sec-WebSocket-Accept header from ${wsUrl}`));
          return;
        }
        settled = true;
        socket.setNoDelay(true);
        resolvePromise(new CdpWebSocket(socket, head));
      });

      req.end();
    });
  }

  sendText(text) {
    if (this.closed) throw new Error("CDP WebSocket is closed");
    const frame = encodeClientFrame(0x1, Buffer.from(String(text), "utf8"));
    this.socket.write(frame);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
    } catch {
      /* ignore */
    }
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }

  _onData(chunk) {
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return;
        payloadLen = this._buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return;
        const bigLen = this._buffer.readBigUInt64BE(offset);
        payloadLen = Number(bigLen);
        offset += 8;
      }

      let maskKey = null;
      if (masked) {
        if (this._buffer.length < offset + 4) return;
        maskKey = this._buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (this._buffer.length < offset + payloadLen) return;

      let payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen));
      this._buffer = this._buffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed) {
          try {
            this.socket.write(encodeClientFrame(0xa, payload));
          } catch {
            /* ignore */
          }
        }
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x8) {
        // Close
        this.close();
        if (this._onClose) this._onClose();
        return;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this._emitMessage(opcode, payload);
        } else {
          this._fragOpcode = opcode;
          this._fragChunks = [payload];
        }
      } else if (opcode === 0x0) {
        if (this._fragOpcode !== null) {
          this._fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(this._fragChunks);
            const op = this._fragOpcode;
            this._fragOpcode = null;
            this._fragChunks = [];
            this._emitMessage(op, full);
          }
        }
      }
    }
  }

  _emitMessage(opcode, payload) {
    if (!this._onMessage) return;
    if (opcode === 0x1) {
      this._onMessage(payload.toString("utf8"));
    } else {
      this._onMessage(payload);
    }
  }
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this._nextId = 1;
    this._pending = new Map();
    this._listeners = new Map();

    ws._onMessage = (raw) => this._handleRawMessage(raw);
    ws._onError = (err) => this._rejectAll(err);
    ws._onClose = () => this._rejectAll(new Error("CDP connection closed"));
  }

  static async connect(wsUrl, options = {}) {
    const ws = await CdpWebSocket.connect(wsUrl, options);
    return new CdpClient(ws);
  }

  _handleRawMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg.id !== undefined) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`);
        err.cdpError = msg.error;
        entry.reject(err);
      } else {
        entry.resolve(msg.result || {});
      }
      return;
    }

    if (msg.method) {
      const handlers = this._listeners.get(msg.method);
      if (handlers) {
        for (const fn of [...handlers]) {
          try {
            fn(msg.params || {}, msg.sessionId);
          } catch {
            /* ignore listener error */
          }
        }
      }
    }
  }

  _rejectAll(err) {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
  }

  onEvent(method, handler) {
    let set = this._listeners.get(method);
    if (!set) {
      set = new Set();
      this._listeners.set(method, set);
    }
    set.add(handler);
  }

  offEvent(method, handler) {
    const set = this._listeners.get(method);
    if (set) set.delete(handler);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 120000) {
    const id = this._nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this._pending.set(id, { resolve: resolvePromise, reject, timer, method });
      try {
        this.ws.sendText(JSON.stringify(payload));
      } catch (err) {
        this._pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async evaluate(
    expression,
    { sessionId = undefined, awaitPromise = true, returnByValue = true, timeoutMs = 120000 } = {},
  ) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise, returnByValue },
      sessionId,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.exception?.value ||
        res.exceptionDetails.text ||
        "Uncaught exception in page";
      throw new Error(`Page evaluation failed: ${desc}`);
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

async function resolveExternalCdpWsUrl(rawCdp, timeoutMs = 5000) {
  const value = String(rawCdp || "").trim();
  if (!value) return null;
  if (value.startsWith("ws://")) return value;

  let baseUrl;
  if (/^\d+$/.test(value)) {
    baseUrl = `http://127.0.0.1:${value}`;
  } else if (value.startsWith("http://")) {
    baseUrl = value.replace(/\/+$/, "");
  } else {
    throw new Error(`Unsupported AGENT_BROWSER_CDP value: ${value}`);
  }

  const versionInfo = await httpGetJson(`${baseUrl}/json/version`, timeoutMs);
  if (!versionInfo?.webSocketDebuggerUrl) {
    throw new Error(`CDP endpoint ${baseUrl}/json/version did not return webSocketDebuggerUrl`);
  }
  return versionInfo.webSocketDebuggerUrl;
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function readDevToolsActivePort(userDataDir) {
  const file = join(userDataDir, "DevToolsActivePort");
  if (!existsSync(file)) return null;
  try {
    const lines = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length >= 2 && /^\d+$/.test(lines[0])) {
      const wsPath = lines[1].startsWith("/") ? lines[1] : `/${lines[1]}`;
      return `ws://127.0.0.1:${lines[0]}${wsPath}`;
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function spawnHeadlessChrome(executablePath, userDataDir, headlessFlag, timeoutMs) {
  const args = [
    headlessFlag,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    "--window-size=1280,720",
    "--proxy-bypass-list=127.0.0.1;localhost;[::1]",
  ];
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
    args.push("--no-sandbox", "--disable-setuid-sandbox");
  }
  args.push("about:blank");

  const childEnv = buildLoopbackSafeEnv(process.env, { stripProxy: false });
  const child = spawn(executablePath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
    windowsHide: true,
  });

  let stderrBuf = "";
  let wsUrlFromStderr = null;
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;

  child.on("error", (err) => {
    spawnError = err;
  });
  child.on("exit", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
  });
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > 32768) stderrBuf = stderrBuf.slice(-16384);
    if (!wsUrlFromStderr) {
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) wsUrlFromStderr = m[1];
    }
  });
  child.stdout.resume();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const found = wsUrlFromStderr || readDevToolsActivePort(userDataDir);
    if (found) {
      return { child, wsUrl: found };
    }
    if (exitCode !== null || exitSignal !== null) {
      throw new Error(
        `Chromium exited early (code=${exitCode}, signal=${exitSignal}) using ${headlessFlag}:\n${stderrBuf.slice(-1500)}`,
      );
    }
    await delay(50);
  }

  try {
    child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  throw new Error(`Timed out waiting for Chromium CDP endpoint (${timeoutMs}ms):\n${stderrBuf.slice(-1500)}`);
}

export async function launchBrowser(options = {}) {
  const timeoutMs = Number(options.timeoutMs ?? 20000);
  const externalCdp = options.cdp ?? process.env.AGENT_BROWSER_CDP;

  if (externalCdp) {
    try {
      const wsUrl = await resolveExternalCdpWsUrl(externalCdp, Math.min(5000, timeoutMs));
      if (wsUrl) {
        const client = await CdpClient.connect(wsUrl, { timeoutMs });
        return {
          client,
          wsUrl,
          external: true,
          executablePath: null,
          async close() {
            client.close();
          },
        };
      }
    } catch (err) {
      if (options.requireExternalCdp) throw err;
      // Fall through to local Chromium launch if AGENT_BROWSER_CDP is stale/unreachable.
    }
  }

  const executablePath = findBrowserExecutable(options);
  if (!executablePath) {
    throw new ChromiumNotFoundError();
  }

  const userDataDir = mkdtempSync(join(tmpdir(), "neodeck-cdp-"));
  let launched;
  try {
    try {
      launched = await spawnHeadlessChrome(executablePath, userDataDir, "--headless=new", timeoutMs);
    } catch (err) {
      // Fallback for older Chromium versions that do not support --headless=new
      if (String(err?.message || "").includes("exited early")) {
        launched = await spawnHeadlessChrome(executablePath, userDataDir, "--headless", timeoutMs);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }

  const { child, wsUrl } = launched;
  let client;
  try {
    client = await CdpClient.connect(wsUrl, { timeoutMs });
  } catch (err) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }

  let closed = false;
  return {
    client,
    wsUrl,
    external: false,
    executablePath,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await client.send("Browser.close", {}, undefined, 3000);
      } catch {
        /* ignore */
      }
      client.close();
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        await Promise.race([
          new Promise((resolveExit) => child.once("exit", resolveExit)),
          delay(2000),
        ]);
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export async function openPage(browser, url, { viewportWidth = 1280, viewportHeight = 720 } = {}) {
  const { client } = browser;
  const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });

  await client.send("Page.enable", {}, sessionId);
  await client.send("Runtime.enable", {}, sessionId);
  await client.send(
    "Emulation.setDeviceMetricsOverride",
    {
      width: viewportWidth,
      height: viewportHeight,
      deviceScaleFactor: 1,
      mobile: false,
    },
    sessionId,
  );

  const consoleErrors = [];
  const onException = (params, sid) => {
    if (sid !== sessionId) return;
    const text =
      params?.exceptionDetails?.exception?.description ||
      params?.exceptionDetails?.text ||
      "Page exception";
    consoleErrors.push(text);
  };
  client.onEvent("Runtime.exceptionThrown", onException);

  await client.send("Page.navigate", { url }, sessionId);

  return {
    targetId,
    sessionId,
    consoleErrors,
    evaluate(expression, opts = {}) {
      return client.evaluate(expression, { ...opts, sessionId });
    },
    async waitForFunction(predicateExpression, { timeoutMs = 120000, pollMs = 150 } = {}) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const value = await client.evaluate(predicateExpression, {
          sessionId,
          awaitPromise: true,
          returnByValue: true,
          timeoutMs: Math.min(30000, timeoutMs),
        });
        if (value) return value;
        await delay(pollMs);
      }
      const errTail = consoleErrors.length ? `\nPage exceptions:\n${consoleErrors.slice(-5).join("\n")}` : "";
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition: ${predicateExpression}${errTail}`);
    },
    async close() {
      client.offEvent("Runtime.exceptionThrown", onException);
      try {
        await client.send("Target.closeTarget", { targetId }, undefined, 5000);
      } catch {
        /* ignore */
      }
    },
  };
}
