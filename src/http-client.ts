import http from "node:http";
import https from "node:https";
import type net from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { attachIdleUnref, createProxyAgents, type ProxyAgentPair } from "./proxy-tunnel.js";
import SteamWebError from "./SteamWebError.js";
import type { ProxyConfiguration } from "./types.js";

const DEFAULT_KEEP_ALIVE_MS = 15_000;
const DEFAULT_DIRECT_MAX_SOCKETS = 4;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_DRAIN_BYTES = 4096;
const ACCEPT_ENCODING = "zstd, br, gzip, deflate";

export type HttpRequestBody = FormData | URLSearchParams | Uint8Array | string;

export interface HttpSendInit {
  method?: string;
  headers?: Record<string, string>;
  body?: HttpRequestBody;
  signal?: AbortSignal;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Headers;
  text(): Promise<string>;
  discard(): void;
}

export interface HttpClientOptions {
  proxy?: ProxyConfiguration;
  timeoutMs?: number;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error("Request aborted.");
  err.name = "AbortError";
  return err;
}

async function serializeBody(
  body: HttpRequestBody | undefined,
): Promise<{ payload?: Buffer; contentType?: string }> {
  if (body === undefined) {
    return {};
  }
  if (typeof body === "string") {
    return { payload: Buffer.from(body, "utf8") };
  }
  if (body instanceof Uint8Array) {
    return { payload: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof URLSearchParams) {
    return {
      payload: Buffer.from(body.toString(), "utf8"),
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  const encoded = new Response(body);
  const contentType = encoded.headers.get("content-type") ?? undefined;
  const payload = Buffer.from(await encoded.arrayBuffer());
  return { payload, contentType };
}

function buildRequestHeaders(
  customHeaders: Record<string, string> | undefined,
  contentType: string | undefined,
  payload: Buffer | undefined,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  if (customHeaders) {
    for (const [key, value] of Object.entries(customHeaders)) {
      headers[key.toLowerCase()] = value;
    }
  }
  if (headers["accept-encoding"] === undefined) {
    headers["accept-encoding"] = ACCEPT_ENCODING;
  }
  if (contentType !== undefined && headers["content-type"] === undefined) {
    headers["content-type"] = contentType;
  }
  if (payload !== undefined) {
    headers["content-length"] = payload.byteLength;
  }
  return headers;
}

function toWebHeaders(rawHeaders: string[]): Headers {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    headers.append(rawHeaders[i] as string, rawHeaders[i + 1] as string);
  }
  return headers;
}

function createDecompressor(
  encoding: string,
): zlib.BrotliDecompress | zlib.Gunzip | zlib.Inflate | zlib.ZstdDecompress | null {
  switch (encoding) {
    case "":
    case "identity":
      return null;
    case "zstd":
      return zlib.createZstdDecompress();
    case "br":
      return zlib.createBrotliDecompress();
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    default:
      throw new SteamWebError(`Unsupported content-encoding: ${encoding}.`);
  }
}

function canDrainCheaply(status: number, headers: Headers): boolean {
  if (status === 204 || status === 304) {
    return true;
  }
  const raw = headers.get("content-length");
  if (!raw || !/^\d+$/.test(raw.trim())) {
    return false;
  }
  return Number(raw) <= MAX_DRAIN_BYTES;
}

function readResponseText(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  headers: Headers,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    res.destroy();
    req.destroy();
    return Promise.reject(createAbortError(signal));
  }

  const encoding = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  let decompressor: ReturnType<typeof createDecompressor>;
  try {
    decompressor = createDecompressor(encoding);
  } catch (error) {
    res.destroy();
    req.destroy();
    return Promise.reject(error);
  }

  const source: Readable = decompressor ? res.pipe(decompressor) : res;

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      res.removeListener("aborted", onAborted);
      res.removeListener("close", onClose);
      res.removeListener("error", onError);
      if (decompressor) {
        decompressor.removeListener("error", onError);
      }
      source.removeListener("data", onData);
      source.removeListener("end", onEnd);
      signal?.removeEventListener("abort", onSignalAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      decompressor?.destroy();
      res.destroy();
      req.destroy();
      reject(err);
    };

    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error): void => fail(err);
    const onAborted = (): void => fail(new Error("Response aborted prematurely."));
    const onClose = (): void => {
      if (!res.complete) {
        fail(new Error("Response closed prematurely."));
      }
    };
    const onSignalAbort = (): void => fail(createAbortError(signal));

    res.once("aborted", onAborted);
    res.once("close", onClose);
    res.once("error", onError);
    if (decompressor) {
      decompressor.once("error", onError);
    }
    source.on("data", onData);
    source.once("end", onEnd);
    signal?.addEventListener("abort", onSignalAbort, { once: true });
  });
}

function createDirectAgents(): ProxyAgentPair {
  const httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_KEEP_ALIVE_MS,
    maxSockets: DEFAULT_DIRECT_MAX_SOCKETS,
    scheduling: "lifo",
  });
  const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: DEFAULT_KEEP_ALIVE_MS,
    maxSockets: DEFAULT_DIRECT_MAX_SOCKETS,
    scheduling: "lifo",
  });
  attachIdleUnref(httpAgent, DEFAULT_KEEP_ALIVE_MS);
  attachIdleUnref(httpsAgent, DEFAULT_KEEP_ALIVE_MS);

  return {
    httpAgent,
    httpsAgent,
    close(): void {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

/**
 * Zero-dependency HTTP/HTTPS client built directly on Node.js core modules (`node:http`,
 * `node:https`, `node:zlib`) with keep-alive socket/proxy reuse and automatic decompression.
 */
export class NodeHttpClient {
  private readonly agents: ProxyAgentPair;

  constructor(options: HttpClientOptions = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.agents = options.proxy
      ? createProxyAgents(options.proxy, timeoutMs)
      : createDirectAgents();
  }

  async send(url: string, init: HttpSendInit = {}): Promise<HttpResponse> {
    const { method = "GET", headers: customHeaders, body, signal } = init;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new SteamWebError(`Invalid request URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new SteamWebError(`Unsupported protocol: ${parsed.protocol}`);
    }

    const { payload, contentType } = await serializeBody(body);
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const headers = buildRequestHeaders(customHeaders, contentType, payload);
    const isHttps = parsed.protocol === "https:";
    const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;

    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false;
      const reqAbort = new AbortController();

      const req = (isHttps ? https : http).request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port,
        path: `${parsed.pathname}${parsed.search}`,
        method: method.toUpperCase(),
        headers,
        agent: isHttps ? this.agents.httpsAgent : this.agents.httpAgent,
        signal: reqAbort.signal,
      });

      const cleanupBeforeResponse = (): void => {
        signal?.removeEventListener("abort", onAbort);
        req.removeListener("response", onResponse);
      };

      const onAbort = (): void => {
        const err = createAbortError(signal);
        reqAbort.abort(err);
        req.destroy();
        if (!settled) {
          settled = true;
          cleanupBeforeResponse();
          reject(err);
        }
      };

      const onError = (err: Error): void => {
        if (!settled) {
          settled = true;
          cleanupBeforeResponse();
          reject(err);
        }
      };

      const onResponse = (res: http.IncomingMessage): void => {
        settled = true;
        cleanupBeforeResponse();

        const status = res.statusCode ?? 500;
        const responseHeaders = toWebHeaders(res.rawHeaders);
        let consumed = false;

        resolve({
          status,
          headers: responseHeaders,
          text(): Promise<string> {
            if (consumed) {
              return Promise.reject(new SteamWebError("Response body has already been consumed."));
            }
            consumed = true;
            return readResponseText(req, res, responseHeaders, signal);
          },
          discard(): void {
            if (consumed) {
              return;
            }
            consumed = true;
            if (canDrainCheaply(status, responseHeaders)) {
              res.resume();
            } else {
              res.destroy();
              req.destroy();
            }
          },
        });
      };

      req.on("socket", (socket: net.Socket) => {
        // Clear any idle keep-alive timer and re-ref while actively serving a request.
        socket.setTimeout(0);
        socket.ref();
      });

      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("error", onError);
      req.once("response", onResponse);

      if (payload !== undefined) {
        req.end(payload);
      } else {
        req.end();
      }
    });
  }

  close(): void {
    this.agents.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
