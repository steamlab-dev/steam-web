import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { NodeHttpClient } from "../http-client.js";
import SteamWebError from "../SteamWebError.js";

function listen(server: net.Server | http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: net.Server | http.Server): Promise<void> {
  return new Promise((resolve) => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

function createTargetServer() {
  let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/json") {
      const payload = Buffer.from(JSON.stringify({ ok: true, method: req.method }));
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": ["sessionid=abc123; Path=/", "extra=1; Path=/"],
      });
      res.end(payload);
      return;
    }

    if (req.url?.startsWith("/enc/")) {
      const enc = req.url.slice("/enc/".length);
      const raw = Buffer.from(`decoded-${enc}`);
      if (enc === "zstd") {
        res.writeHead(200, { "content-encoding": "zstd" });
        res.end(zlib.zstdCompressSync(raw));
        return;
      }
      if (enc === "br") {
        res.writeHead(200, { "content-encoding": "br" });
        res.end(zlib.brotliCompressSync(raw));
        return;
      }
      if (enc === "gzip" || enc === "x-gzip") {
        res.writeHead(200, { "content-encoding": enc });
        res.end(zlib.gzipSync(raw));
        return;
      }
      if (enc === "deflate") {
        res.writeHead(200, { "content-encoding": "deflate" });
        res.end(zlib.deflateSync(raw));
        return;
      }
      if (enc === "identity") {
        res.writeHead(200, { "content-encoding": "identity" });
        res.end(raw);
        return;
      }
      if (enc === "unknown") {
        res.writeHead(200, { "content-encoding": "magic" });
        res.end(raw);
        return;
      }
    }

    if (req.url === "/echo" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, {
          "content-type": String(req.headers["content-type"] ?? "text/plain"),
        });
        res.end(Buffer.concat(chunks));
      });
      return;
    }

    if (req.url === "/small-discard") {
      res.writeHead(200, { "content-length": "4" });
      res.end("tiny");
      return;
    }

    if (req.url === "/no-content") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.url === "/large-discard") {
      res.writeHead(200, { "content-length": "100000" });
      res.write("x".repeat(16384));
      res.flushHeaders();
      return;
    }

    if (req.url === "/truncate") {
      res.writeHead(200, { "content-length": "1000", "content-type": "text/plain" });
      res.write("hello");
      res.flushHeaders();
      setTimeout(() => res.socket?.destroy(), 15);
      return;
    }

    if (req.url === "/truncate-gzip") {
      res.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": "1000",
        "content-type": "text/plain",
      });
      res.write(zlib.gzipSync(Buffer.from("hello")).subarray(0, 10));
      res.flushHeaders();
      setTimeout(() => res.socket?.destroy(), 15);
      return;
    }

    if (req.url === "/hang") {
      return;
    }

    if (req.url === "/slow-body") {
      res.writeHead(200, { "content-length": "1000" });
      res.write("part");
      res.flushHeaders();
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  server.on("connection", () => {
    connections += 1;
  });

  return listen(server).then((port) => ({
    port,
    getConnections: () => connections,
    close: () => closeServer(server),
  }));
}

function createHttpConnectProxy() {
  let tunnels = 0;
  const openSockets = new Set<net.Socket>();
  const server = http.createServer();

  server.on("connect", (req, clientSocket: net.Socket, head) => {
    openSockets.add(clientSocket);
    clientSocket.once("close", () => openSockets.delete(clientSocket));

    const [host, portStr] = (req.url ?? "").split(":");
    const port = Number(portStr);
    const upstream = net.connect({ host, port }, () => {
      tunnels += 1;
      openSockets.add(upstream);
      upstream.once("close", () => openSockets.delete(upstream));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  return listen(server).then((port) => ({
    port,
    getTunnelCount: () => tunnels,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await closeServer(server);
    },
  }));
}

describe("NodeHttpClient", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("reuses direct keep-alive connections and preserves multiple Set-Cookie headers", async () => {
    const target = await createTargetServer();
    const client = new NodeHttpClient();
    cleanups.push(() => client[Symbol.dispose](), target.close);

    const res1 = await client.send(`http://127.0.0.1:${target.port}/json`);
    expect(res1.status).toBe(200);
    expect(res1.headers.getSetCookie()).toEqual(["sessionid=abc123; Path=/", "extra=1; Path=/"]);
    expect(JSON.parse(await res1.text())).toEqual({ ok: true, method: "GET" });

    // Second call to text() rejects cleanly.
    await expect(res1.text()).rejects.toThrow("Response body has already been consumed.");

    const res2 = await client.send(`http://127.0.0.1:${target.port}/json`);
    expect(JSON.parse(await res2.text())).toEqual({ ok: true, method: "GET" });
    expect(target.getConnections()).toBe(1);
  });

  it("tunnels HTTP requests through an HTTP CONNECT proxy with keep-alive reuse", async () => {
    const target = await createTargetServer();
    const proxy = await createHttpConnectProxy();
    const client = new NodeHttpClient({
      proxy: { protocol: "http", host: "127.0.0.1", port: proxy.port },
    });
    cleanups.push(() => client.close(), proxy.close, target.close);

    const res1 = await client.send(`http://127.0.0.1:${target.port}/json`);
    expect(res1.status).toBe(200);
    expect(JSON.parse(await res1.text())).toEqual({ ok: true, method: "GET" });

    const form = new FormData();
    form.append("hello", "world");
    const res2 = await client.send(`http://127.0.0.1:${target.port}/echo`, {
      method: "POST",
      body: form,
    });
    expect(res2.status).toBe(200);
    expect(await res2.text()).toContain("world");

    expect(proxy.getTunnelCount()).toBe(1);
    expect(target.getConnections()).toBe(1);
  });

  it("serializes string, Uint8Array, URLSearchParams, and FormData request bodies", async () => {
    const target = await createTargetServer();
    const client = new NodeHttpClient();
    cleanups.push(() => client.close(), target.close);

    const r1 = await client.send(`http://127.0.0.1:${target.port}/echo`, {
      method: "POST",
      body: "plain-text",
    });
    expect(await r1.text()).toBe("plain-text");

    const r2 = await client.send(`http://127.0.0.1:${target.port}/echo`, {
      method: "POST",
      body: new Uint8Array([65, 66, 67]),
    });
    expect(await r2.text()).toBe("ABC");

    const r3 = await client.send(`http://127.0.0.1:${target.port}/echo`, {
      method: "POST",
      body: new URLSearchParams({ sessionid: "abc" }),
    });
    expect(await r3.text()).toBe("sessionid=abc");
  });

  it("decompresses zstd, br, gzip, deflate, and identity, and rejects unsupported encodings", async () => {
    const target = await createTargetServer();
    const client = new NodeHttpClient();
    cleanups.push(() => client.close(), target.close);

    for (const enc of ["zstd", "br", "gzip", "x-gzip", "deflate", "identity"] as const) {
      const res = await client.send(`http://127.0.0.1:${target.port}/enc/${enc}`);
      expect(await res.text()).toBe(`decoded-${enc}`);
    }

    const bad = await client.send(`http://127.0.0.1:${target.port}/enc/unknown`);
    await expect(bad.text()).rejects.toThrow("Unsupported content-encoding: magic.");
  });

  it("drains small/204 responses on keep-alive and destroys large unwanted responses", async () => {
    const target = await createTargetServer();
    const client = new NodeHttpClient();
    cleanups.push(() => client.close(), target.close);

    const small = await client.send(`http://127.0.0.1:${target.port}/small-discard`);
    small.discard();
    small.discard(); // idempotent
    await new Promise((r) => setTimeout(r, 20));

    const noContent = await client.send(`http://127.0.0.1:${target.port}/no-content`);
    noContent.discard();
    await new Promise((r) => setTimeout(r, 20));

    const reused = await client.send(`http://127.0.0.1:${target.port}/json`);
    expect(reused.status).toBe(200);
    await reused.text();
    expect(target.getConnections()).toBe(1);

    const large = await client.send(`http://127.0.0.1:${target.port}/large-discard`);
    large.discard();

    const afterLarge = await client.send(`http://127.0.0.1:${target.port}/json`);
    expect(afterLarge.status).toBe(200);
    await afterLarge.text();
    expect(target.getConnections()).toBe(2);
  });

  it("rejects invalid URLs, unsupported protocols, truncated bodies, and AbortSignal cancellation", async () => {
    const target = await createTargetServer();
    const client = new NodeHttpClient();
    cleanups.push(() => client.close(), target.close);

    await expect(client.send("not-a-url")).rejects.toBeInstanceOf(SteamWebError);
    await expect(client.send("ftp://example.com/file")).rejects.toThrow(
      "Unsupported protocol: ftp:",
    );

    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-abort"));
    await expect(
      client.send(`http://127.0.0.1:${target.port}/json`, { signal: preAborted.signal }),
    ).rejects.toThrow("pre-abort");

    const trunc = await client.send(`http://127.0.0.1:${target.port}/truncate`);
    await expect(trunc.text()).rejects.toThrow(/Response (aborted|closed) prematurely\./);

    const truncGzip = await client.send(`http://127.0.0.1:${target.port}/truncate-gzip`);
    await expect(truncGzip.text()).rejects.toThrow();

    const reqAbort = new AbortController();
    const t1 = setTimeout(() => reqAbort.abort(new Error("req-abort")), 40);
    try {
      await expect(
        client.send(`http://127.0.0.1:${target.port}/hang`, { signal: reqAbort.signal }),
      ).rejects.toThrow("req-abort");
    } finally {
      clearTimeout(t1);
    }

    const bodyAbort = new AbortController();
    const slowRes = await client.send(`http://127.0.0.1:${target.port}/slow-body`, {
      signal: bodyAbort.signal,
    });
    const t2 = setTimeout(() => bodyAbort.abort(new Error("body-abort")), 30);
    try {
      await expect(slowRes.text()).rejects.toThrow("body-abort");
    } finally {
      clearTimeout(t2);
    }

    // Pre-aborted signal passed before calling text() rejects cleanly.
    const alreadyAborted = new AbortController();
    const resForPreAbort = await client.send(`http://127.0.0.1:${target.port}/slow-body`, {
      signal: alreadyAborted.signal,
    });
    alreadyAborted.abort("non-error-reason");
    await expect(resForPreAbort.text()).rejects.toMatchObject({ name: "AbortError" });

    // Custom accept-encoding/content-type headers are preserved and connection-refused rejects.
    const custom = await client.send(`http://127.0.0.1:${target.port}/enc/identity`, {
      headers: { "Accept-Encoding": "identity", "Content-Type": "text/plain" },
    });
    expect(await custom.text()).toBe("decoded-identity");

    const deadTarget = await createTargetServer();
    const deadPort = deadTarget.port;
    await deadTarget.close();
    await expect(client.send(`http://127.0.0.1:${deadPort}/json`)).rejects.toThrow();

    // Aborting send() cancels an in-flight hanging proxy CONNECT handshake immediately.
    const hangProxySockets = new Set<net.Socket>();
    const hangProxy = net.createServer((s) => {
      hangProxySockets.add(s);
      s.once("close", () => hangProxySockets.delete(s));
    });
    const hangProxyPort = await listen(hangProxy);
    const proxied = new NodeHttpClient({
      proxy: { protocol: "http", host: "127.0.0.1", port: hangProxyPort },
      timeoutMs: 5000,
    });
    cleanups.push(async () => {
      proxied.close();
      for (const s of hangProxySockets) s.destroy();
      await closeServer(hangProxy);
    });
    const abortProxy = new AbortController();
    const proxyTimer = setTimeout(() => abortProxy.abort(new Error("proxy-aborted")), 40);
    try {
      await expect(
        proxied.send(`http://127.0.0.1:${target.port}/json`, { signal: abortProxy.signal }),
      ).rejects.toThrow("proxy-aborted");
    } finally {
      clearTimeout(proxyTimer);
    }
  });
});
