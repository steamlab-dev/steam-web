import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import zlib from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  encodeSocks5Address,
  ProxyFetchDispatcher,
  validateProxyConfiguration,
} from "../proxy-dispatcher.js";
import SteamWebError from "../SteamWebError.js";

function listen(server: net.Server | http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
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

async function createTargetServer(): Promise<{
  port: number;
  getConnections: () => number;
  close: () => Promise<void>;
}> {
  let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/hello") {
      const acceptEnc = String(req.headers["accept-encoding"] ?? "");
      const payload = JSON.stringify({ ok: true, method: req.method });
      if (acceptEnc.includes("br")) {
        const compressed = zlib.brotliCompressSync(Buffer.from(payload));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "br",
          "set-cookie": "sessionid=abc123; Path=/",
        });
        res.end(compressed);
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "sessionid=abc123; Path=/",
      });
      res.end(payload);
      return;
    }

    if (req.url === "/echo-form" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(Buffer.concat(chunks).toString("utf8"));
      });
      return;
    }

    if (req.url === "/truncate") {
      res.writeHead(200, { "content-length": "1000", "content-type": "text/plain" });
      res.write("hello");
      res.flushHeaders();
      setTimeout(() => res.socket?.destroy(), 15);
      return;
    }

    if (req.url === "/hang") {
      // Intentionally never respond to test AbortSignal cancellation.
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  server.on("connection", () => {
    connections += 1;
  });

  const port = await listen(server);
  return {
    port,
    getConnections: () => connections,
    close: () => closeServer(server),
  };
}

async function createHttpConnectProxy(auth?: { user: string; pass: string }): Promise<{
  port: number;
  getTunnelCount: () => number;
  close: () => Promise<void>;
}> {
  let tunnels = 0;
  const openSockets = new Set<{ destroy: () => void }>();
  const server = http.createServer();

  server.on("connect", (req, clientSocket, head) => {
    openSockets.add(clientSocket);
    clientSocket.once("close", () => openSockets.delete(clientSocket));

    if (auth) {
      const expected = `Basic ${Buffer.from(`${auth.user}:${auth.pass}`).toString("base64")}`;
      if (req.headers["proxy-authorization"] !== expected) {
        clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        clientSocket.destroy();
        return;
      }
    }

    const [host, portStr] = (req.url ?? "").split(":");
    const port = Number(portStr);
    if (!host || !Number.isInteger(port)) {
      clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect({ host, port }, () => {
      tunnels += 1;
      openSockets.add(upstream);
      upstream.once("close", () => openSockets.delete(upstream));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });

  const port = await listen(server);
  return {
    port,
    getTunnelCount: () => tunnels,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await closeServer(server);
    },
  };
}

async function createSocks5Proxy(auth?: { user: string; pass: string }): Promise<{
  port: number;
  getTunnelCount: () => number;
  getLastAtyp: () => number | undefined;
  close: () => Promise<void>;
}> {
  let tunnels = 0;
  let lastAtyp: number | undefined;
  const openSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));

    let stage: "greeting" | "auth" | "connect" | "piping" = "greeting";
    let buf: Buffer = Buffer.alloc(0);

    const onData = (chunk: Buffer): void => {
      if (stage === "piping") return;
      buf = Buffer.concat([buf, chunk]);

      if (stage === "greeting") {
        if (buf.length < 2) return;
        const nMethods = buf[1] ?? 0;
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);

        if (auth) {
          socket.write(Buffer.from([0x05, 0x02]));
          stage = "auth";
        } else {
          socket.write(Buffer.from([0x05, 0x00]));
          stage = "connect";
        }
      }

      if (stage === "auth") {
        if (buf.length < 2) return;
        const uLen = buf[1] ?? 0;
        if (buf.length < 3 + uLen) return;
        const pLen = buf[2 + uLen] ?? 0;
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        buf = buf.subarray(3 + uLen + pLen);

        if (auth && (user !== auth.user || pass !== auth.pass)) {
          socket.write(Buffer.from([0x01, 0x01]));
          socket.destroy();
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
        stage = "connect";
      }

      if (stage === "connect") {
        if (buf.length < 4) return;
        const atyp = buf[3];
        lastAtyp = atyp;
        let host = "";
        let offset = 4;

        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4] ?? 0;
          if (buf.length < 7 + len) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          offset = 5 + len;
        } else {
          socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          socket.destroy();
          return;
        }

        const port = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        stage = "piping";
        socket.removeListener("data", onData);

        const upstream = net.connect({ host, port }, () => {
          tunnels += 1;
          openSockets.add(upstream);
          upstream.once("close", () => openSockets.delete(upstream));
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (rest.length > 0) upstream.write(rest);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        socket.on("error", () => upstream.destroy());
      }
    };

    socket.on("data", onData);
    socket.on("error", () => socket.destroy());
  });

  const port = await listen(server);
  return {
    port,
    getTunnelCount: () => tunnels,
    getLastAtyp: () => lastAtyp,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await closeServer(server);
    },
  };
}

describe("ProxyFetchDispatcher", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("validates proxy configuration strictly including CRLF/whitespace hosts", () => {
    expect(() =>
      validateProxyConfiguration({ protocol: "ftp" as never, host: "127.0.0.1", port: 8080 }),
    ).toThrow(SteamWebError);
    expect(() => validateProxyConfiguration({ protocol: "http", host: "   ", port: 8080 })).toThrow(
      SteamWebError,
    );
    expect(() =>
      validateProxyConfiguration({ protocol: "http", host: "proxy\r\nEvil: 1", port: 8080 }),
    ).toThrow(SteamWebError);
    expect(() =>
      validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 0 }),
    ).toThrow(SteamWebError);
    expect(() =>
      validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 70000 }),
    ).toThrow(SteamWebError);
    expect(() =>
      validateProxyConfiguration({
        protocol: "http",
        host: "127.0.0.1",
        port: 8080,
        username: "only-user",
      }),
    ).toThrow(SteamWebError);
    expect(() =>
      validateProxyConfiguration({
        protocol: "socks5",
        host: "127.0.0.1",
        port: 1080,
        username: "u".repeat(256),
        password: "p",
      }),
    ).toThrow(SteamWebError);
  });

  it("encodes IPv4, domain, compressed IPv6, and IPv4-mapped IPv6 addresses for SOCKS5", () => {
    expect(encodeSocks5Address("127.0.0.1")).toEqual(Buffer.from([0x01, 127, 0, 0, 1]));
    expect(encodeSocks5Address("steamcommunity.com")).toEqual(
      Buffer.concat([Buffer.from([0x03, 18]), Buffer.from("steamcommunity.com", "utf8")]),
    );
    expect(encodeSocks5Address("::1")).toEqual(
      Buffer.from([0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    );
    expect(encodeSocks5Address("::")).toEqual(Buffer.alloc(17).fill(0x04, 0, 1));
    expect(encodeSocks5Address("2001:db8::1")).toEqual(
      Buffer.from([0x04, 0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
    );
    expect(encodeSocks5Address("::ffff:127.0.0.1")).toEqual(
      Buffer.from([0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1]),
    );
  });

  it("tunnels GET (Brotli + Set-Cookie), POST (FormData), and reuses keep-alive tunnel over HTTP CONNECT", async () => {
    const target = await createTargetServer();
    const proxy = await createHttpConnectProxy({ user: "alice", pass: "secret" });
    const dispatcher = new ProxyFetchDispatcher({
      protocol: "http",
      host: "127.0.0.1",
      port: proxy.port,
      username: "alice",
      password: "secret",
    });
    cleanups.push(() => dispatcher.close(), proxy.close, target.close);

    const res1 = await fetch(`http://127.0.0.1:${target.port}/hello`, {
      dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.getSetCookie()).toEqual(["sessionid=abc123; Path=/"]);
    expect(await res1.json()).toEqual({ ok: true, method: "GET" });

    const form = new FormData();
    form.append("hello", "world");
    const res2 = await fetch(`http://127.0.0.1:${target.port}/echo-form`, {
      method: "POST",
      body: form,
      dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    expect(res2.status).toBe(200);
    expect(await res2.text()).toContain("world");

    expect(proxy.getTunnelCount()).toBe(1);
    expect(target.getConnections()).toBe(1);
  });

  it("rejects bad credentials on HTTP CONNECT proxy", async () => {
    const target = await createTargetServer();
    const proxy = await createHttpConnectProxy({ user: "alice", pass: "secret" });
    const dispatcher = new ProxyFetchDispatcher({
      protocol: "http",
      host: "127.0.0.1",
      port: proxy.port,
      username: "alice",
      password: "wrong",
    });
    cleanups.push(() => dispatcher.close(), proxy.close, target.close);

    await expect(
      fetch(`http://127.0.0.1:${target.port}/hello`, {
        dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      }),
    ).rejects.toThrow();
  });

  it("tunnels requests over SOCKS5 with RFC 1929 auth, domain ATYP=0x03, and keep-alive reuse", async () => {
    const target = await createTargetServer();
    const proxy = await createSocks5Proxy({ user: "bob", pass: "pw123" });
    const dispatcher = new ProxyFetchDispatcher({
      protocol: "socks5",
      host: "127.0.0.1",
      port: proxy.port,
      username: "bob",
      password: "pw123",
    });
    cleanups.push(() => dispatcher.close(), proxy.close, target.close);

    const res1 = await fetch(`http://localhost:${target.port}/hello`, {
      dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, method: "GET" });
    expect(proxy.getLastAtyp()).toBe(0x03);

    const res2 = await fetch(`http://localhost:${target.port}/hello`, {
      dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ ok: true, method: "GET" });

    expect(proxy.getTunnelCount()).toBe(1);
    expect(target.getConnections()).toBe(1);
  });

  it("rejects bad credentials on SOCKS5 proxy and supports unauthenticated SOCKS5", async () => {
    const target = await createTargetServer();
    const authProxy = await createSocks5Proxy({ user: "bob", pass: "pw123" });
    const badDispatcher = new ProxyFetchDispatcher({
      protocol: "socks5",
      host: "127.0.0.1",
      port: authProxy.port,
      username: "bob",
      password: "nope",
    });
    cleanups.push(() => badDispatcher.close(), authProxy.close, target.close);

    await expect(
      fetch(`http://127.0.0.1:${target.port}/hello`, {
        dispatcher: badDispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      }),
    ).rejects.toThrow();

    const openProxy = await createSocks5Proxy();
    const openDispatcher = new ProxyFetchDispatcher({
      protocol: "socks5",
      host: "127.0.0.1",
      port: openProxy.port,
    });
    cleanups.push(() => openDispatcher.close(), openProxy.close);

    const res = await fetch(`http://127.0.0.1:${target.port}/hello`, {
      dispatcher: openDispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, method: "GET" });
  });

  it("rejects on premature response close and cancels hung requests via AbortSignal", async () => {
    const target = await createTargetServer();
    const proxy = await createHttpConnectProxy();
    const dispatcher = new ProxyFetchDispatcher({
      protocol: "http",
      host: "127.0.0.1",
      port: proxy.port,
    });
    cleanups.push(() => dispatcher.close(), proxy.close, target.close);

    const truncRes = await fetch(`http://127.0.0.1:${target.port}/truncate`, {
      dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
    });
    await expect(truncRes.text()).rejects.toThrow();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("aborted-by-test")), 50);
    try {
      await expect(
        fetch(`http://127.0.0.1:${target.port}/hang`, {
          signal: controller.signal,
          dispatcher: dispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
        }),
      ).rejects.toThrow("aborted-by-test");
    } finally {
      clearTimeout(timer);
    }
  });
});
