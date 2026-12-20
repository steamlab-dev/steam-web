import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import SteamWebError from "./SteamWebError.js";
import type { ProxyConfiguration } from "./types.js";

const DEFAULT_KEEP_ALIVE_MS = 15_000;
const DEFAULT_MAX_SOCKETS = 2;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const VALID_PROTOCOLS = new Set(["http", "https", "socks5"]);
const UNSAFE_HOST_CHARS = /[\s\p{Cc}]/u;

interface DispatchOptions {
  origin: string | URL;
  path: string;
  method?: string;
  headers?: unknown;
  body?: unknown;
}

interface DispatchHandler {
  onConnect?: (abort: (err?: Error) => void) => void;
  onHeaders?: (
    statusCode: number,
    headers: Buffer[],
    resume: () => void,
    statusText: string,
  ) => boolean | undefined;
  onData?: (chunk: Buffer) => boolean | undefined;
  onComplete?: (trailers: Buffer[]) => void;
  onError?: (err: Error) => void;
}

export function validateProxyConfiguration(proxy: ProxyConfiguration): void {
  if (!VALID_PROTOCOLS.has(proxy.protocol)) {
    throw new SteamWebError("Invalid proxy protocol. Expected 'http', 'https', or 'socks5'.");
  }
  if (
    typeof proxy.host !== "string" ||
    proxy.host.length === 0 ||
    UNSAFE_HOST_CHARS.test(proxy.host)
  ) {
    throw new SteamWebError(
      "Proxy host must be a non-empty string without whitespace or control characters.",
    );
  }
  if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) {
    throw new SteamWebError("Proxy port must be an integer between 1 and 65535.");
  }

  const hasUser = proxy.username !== undefined;
  const hasPass = proxy.password !== undefined;
  if (hasUser !== hasPass) {
    throw new SteamWebError("Proxy username and password must both be provided or both omitted.");
  }
  if (hasUser && hasPass) {
    if (typeof proxy.username !== "string" || typeof proxy.password !== "string") {
      throw new SteamWebError("Proxy credentials must be strings.");
    }
    if (proxy.protocol === "socks5") {
      if (
        Buffer.byteLength(proxy.username, "utf8") > 255 ||
        Buffer.byteLength(proxy.password, "utf8") > 255
      ) {
        throw new SteamWebError("SOCKS5 credentials must be at most 255 UTF-8 bytes.");
      }
    }
  }
}

function readUntil(
  socket: net.Socket,
  check: (buf: Buffer) => number | null,
  maxBytes: number,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} aborted.`));
      return;
    }

    let buffered: Buffer = Buffer.alloc(0);
    let settled = false;

    const cleanup = (): void => {
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
      socket.removeListener("timeout", onTimeout);
      signal?.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (needed: number): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const head = buffered.subarray(0, needed);
      const rest = buffered.subarray(needed);
      if (rest.length > 0) {
        socket.unshift(rest);
      }
      resolve(head);
    };

    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      const needed = check(buffered);
      if (needed !== null) {
        succeed(needed);
        return;
      }
      if (buffered.length > maxBytes) {
        fail(new SteamWebError(`${label} response exceeded ${maxBytes} bytes.`));
      }
    };

    const onError = (err: Error): void => fail(err);
    const onClose = (): void => fail(new SteamWebError(`${label} socket closed unexpectedly.`));
    const onTimeout = (): void => fail(new SteamWebError(`${label} timed out.`));
    const onAbort = (): void => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error(`${label} aborted.`);
      socket.destroy(err);
      fail(err);
    };

    socket.setTimeout(timeoutMs);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("timeout", onTimeout);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForConnect(
  socket: net.Socket,
  event: "connect" | "secureConnect",
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} aborted.`));
      return;
    }

    let settled = false;

    const cleanup = (): void => {
      socket.removeListener(event, onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("timeout", onTimeout);
      signal?.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
    };

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onTimeout = (): void => onError(new SteamWebError(`${label} timed out.`));
    const onAbort = (): void => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error(`${label} aborted.`);
      socket.destroy(err);
      onError(err);
    };

    socket.setTimeout(timeoutMs);
    socket.once(event, onConnect);
    socket.once("error", onError);
    socket.once("timeout", onTimeout);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function formatHostForAuthority(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function assertSafeTargetHost(targetHost: string): void {
  if (!targetHost || UNSAFE_HOST_CHARS.test(targetHost)) {
    throw new SteamWebError("Invalid target host.");
  }
}

export async function openHttpConnectTunnel(
  proxy: ProxyConfiguration,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  assertSafeTargetHost(targetHost);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Proxy CONNECT aborted.");
  }

  const socket: net.Socket =
    proxy.protocol === "https"
      ? tls.connect({
          host: proxy.host,
          port: proxy.port,
          servername: net.isIP(proxy.host) === 0 ? proxy.host : undefined,
        })
      : net.connect({ host: proxy.host, port: proxy.port });

  try {
    await waitForConnect(
      socket,
      proxy.protocol === "https" ? "secureConnect" : "connect",
      timeoutMs,
      "Proxy connection",
      signal,
    );

    const authority = `${formatHostForAuthority(targetHost)}:${targetPort}`;
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    if (proxy.username !== undefined && proxy.password !== undefined) {
      const encoded = Buffer.from(`${proxy.username}:${proxy.password}`, "utf8").toString("base64");
      lines.push(`Proxy-Authorization: Basic ${encoded}`);
    }
    lines.push("Connection: keep-alive", "", "");
    socket.write(lines.join("\r\n"));

    const headerBuf = await readUntil(
      socket,
      (buf) => {
        const idx = buf.indexOf("\r\n\r\n");
        return idx === -1 ? null : idx + 4;
      },
      MAX_CONNECT_HEADER_BYTES,
      timeoutMs,
      "HTTP CONNECT",
      signal,
    );

    const statusLine = headerBuf.toString("latin1").split("\r\n", 1)[0] ?? "";
    const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
    const statusCode = match ? Number(match[1]) : 0;
    if (statusCode !== 200) {
      throw new SteamWebError(`Proxy CONNECT rejected with status ${statusCode || statusLine}.`);
    }

    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export function encodeSocks5Address(host: string): Buffer {
  const bare = stripIpv6Brackets(host);
  const ipVersion = net.isIP(bare);

  if (ipVersion === 4) {
    const octets = bare.split(".").map(Number);
    return Buffer.from([0x01, ...octets]);
  }

  if (ipVersion === 6) {
    const halves = bare.split("::");
    if (halves.length > 2) {
      throw new SteamWebError(`Invalid IPv6 address: ${bare}`);
    }

    const expandSide = (side: string): string[] => {
      if (!side) return [];
      const parts = side.split(":");
      const last = parts[parts.length - 1];
      if (last && net.isIP(last) === 4) {
        const octets = last.split(".").map(Number);
        const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
        const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
        return [...parts.slice(0, -1), hi, lo];
      }
      return parts;
    };

    const left = expandSide(halves[0] ?? "");
    const right = halves.length === 2 ? expandSide(halves[1] ?? "") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0 || (halves.length === 1 && missing !== 0)) {
      throw new SteamWebError(`Invalid IPv6 address: ${bare}`);
    }

    const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
    const buf = Buffer.alloc(17);
    buf[0] = 0x04;
    for (let i = 0; i < 8; i += 1) {
      buf.writeUInt16BE(Number.parseInt(groups[i] || "0", 16), 1 + i * 2);
    }
    return buf;
  }

  const hostBytes = Buffer.from(bare, "utf8");
  if (hostBytes.length > 255) {
    throw new SteamWebError("Target hostname exceeds SOCKS5 maximum length of 255 bytes.");
  }
  return Buffer.concat([Buffer.from([0x03, hostBytes.length]), hostBytes]);
}

export async function openSocks5Tunnel(
  proxy: ProxyConfiguration,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  assertSafeTargetHost(targetHost);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("SOCKS5 CONNECT aborted.");
  }

  const socket = net.connect({ host: proxy.host, port: proxy.port });

  try {
    await waitForConnect(socket, "connect", timeoutMs, "Proxy connection", signal);

    const hasAuth = proxy.username !== undefined && proxy.password !== undefined;
    const greeting = hasAuth
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);

    const methodReply = await readUntil(
      socket,
      (buf) => (buf.length >= 2 ? 2 : null),
      16,
      timeoutMs,
      "SOCKS5 greeting",
      signal,
    );

    if (methodReply[0] !== 0x05) {
      throw new SteamWebError("Invalid SOCKS5 version in greeting response.");
    }
    if (methodReply[1] === 0x02) {
      if (!hasAuth || proxy.username === undefined || proxy.password === undefined) {
        throw new SteamWebError(
          "SOCKS5 proxy requested authentication but no credentials were provided.",
        );
      }
      const userBuf = Buffer.from(proxy.username, "utf8");
      const passBuf = Buffer.from(proxy.password, "utf8");
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf,
        ]),
      );

      const authReply = await readUntil(
        socket,
        (buf) => (buf.length >= 2 ? 2 : null),
        16,
        timeoutMs,
        "SOCKS5 auth",
        signal,
      );
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
        throw new SteamWebError("SOCKS5 proxy authentication failed.");
      }
    } else if (methodReply[1] !== 0x00) {
      throw new SteamWebError(
        `SOCKS5 proxy selected unsupported auth method 0x${(methodReply[1] ?? 0).toString(16)}.`,
      );
    }

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const connectReply = await readUntil(
      socket,
      (buf) => {
        if (buf.length < 4) return null;
        const atyp = buf[3];
        if (atyp === 0x01) return buf.length >= 10 ? 10 : null;
        if (atyp === 0x04) return buf.length >= 22 ? 22 : null;
        if (atyp === 0x03) {
          if (buf.length < 5) return null;
          const total = 5 + (buf[4] ?? 0) + 2;
          return buf.length >= total ? total : null;
        }
        return buf.length;
      },
      512,
      timeoutMs,
      "SOCKS5 connect",
      signal,
    );

    if (connectReply[0] !== 0x05) {
      throw new SteamWebError("Invalid SOCKS5 version in connect response.");
    }
    if (connectReply[1] !== 0x00) {
      throw new SteamWebError(
        `SOCKS5 CONNECT failed with code 0x${(connectReply[1] ?? 0).toString(16)}.`,
      );
    }

    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function openProxyTunnel(
  proxy: ProxyConfiguration,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return proxy.protocol === "socks5"
    ? openSocks5Tunnel(proxy, targetHost, targetPort, timeoutMs, signal)
    : openHttpConnectTunnel(proxy, targetHost, targetPort, timeoutMs, signal);
}

function attachIdleUnref(agent: http.Agent | https.Agent, idleMs: number): void {
  agent.on("free", (socket: net.Socket) => {
    socket.setTimeout(idleMs);
    socket.unref();
  });
}

function createHttpProxyAgent(proxy: ProxyConfiguration, timeoutMs: number): http.Agent {
  const agent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_KEEP_ALIVE_MS,
    maxSockets: DEFAULT_MAX_SOCKETS,
    scheduling: "lifo",
  });

  const proto = agent as unknown as {
    createConnection: (
      options: http.ClientRequestArgs & { signal?: AbortSignal },
      callback?: (err: Error | null, socket?: net.Socket) => void,
    ) => net.Socket | undefined;
  };

  proto.createConnection = (options, callback) => {
    const targetHost = stripIpv6Brackets(String(options.host ?? options.hostname ?? ""));
    const targetPort = Number(options.port ?? 80);

    openProxyTunnel(proxy, targetHost, targetPort, timeoutMs, options.signal).then(
      (socket) => {
        socket.on("timeout", () => socket.destroy());
        callback?.(null, socket);
      },
      (err: unknown) => {
        callback?.(err instanceof Error ? err : new Error(String(err)));
      },
    );
    return undefined;
  };

  attachIdleUnref(agent, DEFAULT_KEEP_ALIVE_MS);
  return agent;
}

function createHttpsProxyAgent(proxy: ProxyConfiguration, timeoutMs: number): https.Agent {
  const agent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_KEEP_ALIVE_MS,
    maxSockets: DEFAULT_MAX_SOCKETS,
    scheduling: "lifo",
  });

  const proto = agent as unknown as {
    createConnection: (
      options: https.RequestOptions & { signal?: AbortSignal },
      callback?: (err: Error | null, socket?: net.Socket) => void,
    ) => net.Socket | undefined;
  };

  proto.createConnection = (options, callback) => {
    const targetHost = stripIpv6Brackets(String(options.host ?? options.hostname ?? ""));
    const targetPort = Number(options.port ?? 443);
    const servername =
      typeof options.servername === "string"
        ? options.servername
        : net.isIP(targetHost) === 0
          ? targetHost
          : undefined;
    const signal = options.signal;

    openProxyTunnel(proxy, targetHost, targetPort, timeoutMs, signal).then(
      async (tunnel) => {
        const tlsSocket = tls.connect({
          socket: tunnel,
          servername,
        });
        try {
          await waitForConnect(
            tlsSocket,
            "secureConnect",
            timeoutMs,
            "Proxy TLS handshake",
            signal,
          );
          tlsSocket.on("timeout", () => tlsSocket.destroy());
          callback?.(null, tlsSocket);
        } catch (err) {
          tlsSocket.destroy();
          callback?.(err instanceof Error ? err : new Error(String(err)));
        }
      },
      (err: unknown) => {
        callback?.(err instanceof Error ? err : new Error(String(err)));
      },
    );
    return undefined;
  };

  attachIdleUnref(agent, DEFAULT_KEEP_ALIVE_MS);
  return agent;
}

function normalizeHeaders(raw: unknown): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  if (!raw) return out;

  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const key = String(raw[i]).toLowerCase();
      const val = String(raw[i + 1]);
      const existing = out[key];
      if (existing === undefined) {
        out[key] = val;
      } else if (Array.isArray(existing)) {
        existing.push(val);
      } else {
        out[key] = [String(existing), val];
      }
    }
    return out;
  }

  if (typeof raw === "object") {
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (val === undefined) continue;
      const lower = key.toLowerCase();
      out[lower] = Array.isArray(val) ? val.map(String) : String(val);
    }
  }

  return out;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
  );
}

function waitForDrain(req: http.ClientRequest): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      req.removeListener("drain", done);
      req.removeListener("close", done);
      req.removeListener("error", done);
      resolve();
    };
    req.once("drain", done);
    req.once("close", done);
    req.once("error", done);
  });
}

/**
 * Zero-dependency keep-alive Fetch dispatcher that tunnels HTTP/HTTPS requests through
 * an HTTP, HTTPS, or SOCKS5 proxy using only Node.js built-in networking modules.
 */
export class ProxyFetchDispatcher {
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(proxy: ProxyConfiguration, timeoutMs = 30_000) {
    validateProxyConfiguration(proxy);
    this.httpAgent = createHttpProxyAgent(proxy, timeoutMs);
    this.httpsAgent = createHttpsProxyAgent(proxy, timeoutMs);
  }

  dispatch(opts: DispatchOptions, handler: DispatchHandler): boolean {
    const url = new URL(opts.path, opts.origin);
    const isHttps = url.protocol === "https:";
    const headers = normalizeHeaders(opts.headers);
    const method = opts.method ?? "GET";
    const reqAbort = new AbortController();

    let errored = false;
    const emitError = (err: unknown): void => {
      if (errored) return;
      errored = true;
      handler.onError?.(err instanceof Error ? err : new Error(String(err)));
    };

    const req = (isHttps ? https : http).request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method,
      headers,
      agent: isHttps ? this.httpsAgent : this.httpAgent,
      signal: reqAbort.signal,
    });

    req.on("socket", (socket: net.Socket) => {
      // Clear any idle keep-alive timer and re-ref while actively serving a request.
      socket.setTimeout(0);
      socket.ref();
    });

    const abort = (err?: Error): void => {
      const reason = err ?? new Error("Request aborted");
      reqAbort.abort(reason);
      req.destroy(reason);
    };

    handler.onConnect?.(abort);

    req.once("error", emitError);

    req.once("response", (res) => {
      let completed = false;
      res.once("error", emitError);
      res.once("aborted", () => {
        if (!completed) {
          emitError(new Error("Response aborted prematurely"));
        }
      });
      res.once("close", () => {
        if (!completed && !errored) {
          emitError(new Error("Response closed prematurely"));
        }
      });

      const rawHeaders: Buffer[] = [];
      for (const h of res.rawHeaders) {
        rawHeaders.push(Buffer.from(h, "latin1"));
      }

      const keepReading = handler.onHeaders?.(
        res.statusCode ?? 500,
        rawHeaders,
        () => res.resume(),
        res.statusMessage ?? "",
      );
      if (keepReading === false) {
        res.pause();
      }

      res.on("data", (chunk: Buffer) => {
        if (handler.onData?.(chunk) === false) {
          res.pause();
        }
      });

      res.once("end", () => {
        completed = true;
        const trailers: Buffer[] = [];
        for (const t of res.rawTrailers) {
          trailers.push(Buffer.from(t, "latin1"));
        }
        handler.onComplete?.(trailers);
      });
    });

    const body = opts.body;
    if (body === null || body === undefined) {
      req.end();
    } else if (typeof body === "string" || body instanceof Uint8Array) {
      req.end(body);
    } else if (isAsyncIterable(body)) {
      void (async () => {
        try {
          for await (const chunk of body) {
            if (req.destroyed) break;
            const buf =
              typeof chunk === "string" || chunk instanceof Uint8Array
                ? chunk
                : Buffer.from(chunk as ArrayBuffer);
            if (!req.write(buf)) {
              await waitForDrain(req);
            }
          }
          if (!req.destroyed) {
            req.end();
          }
        } catch (err) {
          req.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    } else {
      req.end();
    }

    return true;
  }

  /**
   * Immediately destroys all idle keep-alive proxy sockets owned by this dispatcher.
   */
  close(): void {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
