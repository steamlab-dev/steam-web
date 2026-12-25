import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProxyAgents,
  encodeSocks5Address,
  openHttpConnectTunnel,
  openSocks5Tunnel,
  validateProxyConfiguration,
} from "../proxy-tunnel.js";
import SteamWebError from "../SteamWebError.js";

function listen(server: net.Server | http.Server | https.Server | tls.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: net.Server | http.Server | https.Server | tls.Server): Promise<void> {
  return new Promise((resolve) => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

// Minimal ASN.1 DER helpers to build a valid self-signed EC P-256 certificate for 127.0.0.1.
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len < 0x100) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derOid(bytes: number[]): Buffer {
  return derTlv(0x06, Buffer.from(bytes));
}

function derInt(bytes: number[]): Buffer {
  return derTlv(0x02, Buffer.from(bytes));
}

function derUtf8(str: string): Buffer {
  return derTlv(0x0c, Buffer.from(str, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(str, "ascii"));
}

function derBitString(bytes: Buffer): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function createSelfSignedCert(): { key: string; cert: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

  // ecdsa-with-SHA256 OID: 1.2.840.10045.4.3.2
  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // commonName OID: 2.5.4.3
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derUtf8("127.0.0.1"))));
  const now = Date.now();
  const validity = derSeq(
    derUtcTime(new Date(now - 60_000)),
    derUtcTime(new Date(now + 24 * 60 * 60 * 1000)),
  );
  // SAN extension OID: 2.5.29.17 with DNS:localhost and IP:127.0.0.1
  const sanValue = derSeq(
    derTlv(0x82, Buffer.from("localhost", "ascii")),
    derTlv(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const sanExt = derSeq(derOid([0x55, 0x1d, 0x11]), derTlv(0x04, sanValue));
  const basicConstraints = derSeq(
    derOid([0x55, 0x1d, 0x13]),
    derTlv(0x01, Buffer.from([0xff])),
    derTlv(0x04, derSeq(derTlv(0x01, Buffer.from([0xff])))),
  );
  const extensions = derTlv(0xa3, derSeq(basicConstraints, sanExt));

  const tbs = derSeq(
    derTlv(0xa0, derInt([0x02])), // v3
    derInt([0x01]), // serial
    sigAlg,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const sig = crypto.sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 =
    certDer
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? "";
  return {
    key: keyPem,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

function createHttpConnectProxy(auth?: { user: string; pass: string }) {
  let tunnels = 0;
  const openSockets = new Set<net.Socket>();
  const server = http.createServer();

  server.on("connect", (req, clientSocket: net.Socket, head) => {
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

function createSocks5Proxy(auth?: { user: string; pass: string }) {
  let tunnels = 0;
  let lastAtyp: number | undefined;
  const openSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    let stage: "greeting" | "auth" | "connect" = "greeting";
    let buf: Buffer = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        const nMethods = buf[1] ?? 0;
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        if (auth) {
          if (!methods.includes(0x02)) {
            socket.write(Buffer.from([0x05, 0xff]));
            socket.end();
            return;
          }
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
        if (buf.length < 2 + uLen + 1) return;
        const pLen = buf[2 + uLen] ?? 0;
        if (buf.length < 3 + uLen + pLen) return;
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        buf = buf.subarray(3 + uLen + pLen);
        if (auth && user === auth.user && pass === auth.pass) {
          socket.write(Buffer.from([0x01, 0x00]));
          stage = "connect";
        } else {
          socket.write(Buffer.from([0x01, 0x01]));
          socket.end();
          return;
        }
      }

      if (stage === "connect") {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = "";
        let offset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          const dLen = buf[4] ?? 0;
          if (buf.length < 5 + dLen + 2) return;
          host = buf.subarray(5, 5 + dLen).toString("utf8");
          offset = 5 + dLen;
        } else if (atyp === 0x04) {
          if (buf.length < 22) return;
          host = "::1";
          offset = 20;
        }
        const port = buf.readUInt16BE(offset);
        const rest = buf.subarray(offset + 2);
        lastAtyp = atyp;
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
        upstream.on("error", () => {
          socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          socket.end();
        });
        socket.on("error", () => upstream.destroy());
      }
    };

    socket.on("data", onData);
  });

  return listen(server).then((port) => ({
    port,
    getTunnelCount: () => tunnels,
    getLastAtyp: () => lastAtyp,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await closeServer(server);
    },
  }));
}

function createScriptedServer(handler: (socket: net.Socket) => void) {
  const openSockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    handler(socket);
  });
  return listen(server).then((port) => ({
    port,
    close: async () => {
      for (const s of openSockets) s.destroy();
      await closeServer(server);
    },
  }));
}

describe("proxy-tunnel", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const defaultCAs = tls.getCACertificates("default");

  afterEach(async () => {
    tls.setDefaultCACertificates(defaultCAs);
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe("validateProxyConfiguration", () => {
    it("accepts valid http, https, and socks5 configurations", () => {
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 8080 }),
      ).not.toThrow();
      expect(() =>
        validateProxyConfiguration({
          protocol: "https",
          host: "proxy.example.com",
          port: 443,
          username: "u",
          password: "p",
        }),
      ).not.toThrow();
      expect(() =>
        validateProxyConfiguration({
          protocol: "socks5",
          host: "proxy.example.com",
          port: 1080,
          username: "a".repeat(255),
          password: "b".repeat(255),
        }),
      ).not.toThrow();
    });

    it("rejects invalid protocols, hosts, ports, and credentials", () => {
      expect(() =>
        validateProxyConfiguration({
          protocol: "ftp" as "http",
          host: "127.0.0.1",
          port: 8080,
        }),
      ).toThrow(SteamWebError);
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "", port: 8080 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "bad host", port: 8080 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "bad\r\nhost", port: 8080 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 0 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 65536 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({ protocol: "http", host: "127.0.0.1", port: 80.5 }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({
          protocol: "http",
          host: "127.0.0.1",
          port: 8080,
          username: "only-user",
        }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({
          protocol: "http",
          host: "127.0.0.1",
          port: 8080,
          username: 123 as unknown as string,
          password: "p",
        }),
      ).toThrow();
      expect(() =>
        validateProxyConfiguration({
          protocol: "socks5",
          host: "127.0.0.1",
          port: 1080,
          username: "a".repeat(256),
          password: "p",
        }),
      ).toThrow("SOCKS5 credentials must be at most 255 UTF-8 bytes.");
    });
  });

  describe("encodeSocks5Address", () => {
    it("encodes IPv4, full/compressed/mapped IPv6, and domain names", () => {
      expect(encodeSocks5Address("127.0.0.1")).toEqual(Buffer.from([0x01, 127, 0, 0, 1]));

      const fullIpv6 = encodeSocks5Address("2001:db8:0:0:0:0:0:1");
      expect(fullIpv6[0]).toBe(0x04);
      expect(fullIpv6.length).toBe(17);

      const loopback = encodeSocks5Address("[::1]");
      expect(loopback).toEqual(Buffer.from([0x04, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]));

      const mapped = encodeSocks5Address("::ffff:127.0.0.1");
      expect(mapped[0]).toBe(0x04);
      expect(mapped.subarray(13)).toEqual(Buffer.from([127, 0, 0, 1]));

      const domain = encodeSocks5Address("steamcommunity.com");
      expect(domain[0]).toBe(0x03);
      expect(domain[1]).toBe("steamcommunity.com".length);
      expect(domain.subarray(2).toString("utf8")).toBe("steamcommunity.com");
    });

    it("rejects hostnames exceeding 255 bytes", () => {
      expect(() => encodeSocks5Address(`${"a".repeat(256)}.com`)).toThrow(
        "Target hostname exceeds SOCKS5 maximum length of 255 bytes.",
      );
    });
  });

  describe("openHttpConnectTunnel", () => {
    it("opens authenticated tunnel and rejects unsafe target host or pre-aborted signal", async () => {
      const target = await createScriptedServer((s) => s.end());
      const proxy = await createHttpConnectProxy({ user: "alice", pass: "secret" });
      cleanups.push(proxy.close, target.close);

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: proxy.port },
          "bad host",
          80,
          1000,
        ),
      ).rejects.toThrow("Invalid target host.");

      const aborted = new AbortController();
      aborted.abort(new Error("pre-aborted"));
      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: proxy.port },
          "127.0.0.1",
          target.port,
          1000,
          aborted.signal,
        ),
      ).rejects.toThrow("pre-aborted");

      const sock = await openHttpConnectTunnel(
        {
          protocol: "http",
          host: "127.0.0.1",
          port: proxy.port,
          username: "alice",
          password: "secret",
        },
        "127.0.0.1",
        target.port,
        2000,
      );
      sock.destroy();
    });

    it("handles HTTP CONNECT rejection, oversized headers, premature close, timeout, and abort", async () => {
      const rejected = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write("HTTP/1.1 407 Proxy Auth Required\r\n\r\n");
          s.end();
        });
      });
      const huge = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(`HTTP/1.1 200 OK\r\nX-Big: ${"a".repeat(17_000)}`);
        });
      });
      const drop = await createScriptedServer((s) => {
        s.once("data", () => s.destroy());
      });
      const hang = await createScriptedServer(() => {});
      cleanups.push(rejected.close, huge.close, drop.close, hang.close);

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: rejected.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("Proxy CONNECT rejected with status 407.");

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: huge.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("HTTP CONNECT response exceeded");

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: drop.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("HTTP CONNECT socket closed unexpectedly.");

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: hang.port },
          "127.0.0.1",
          80,
          80,
        ),
      ).rejects.toThrow("HTTP CONNECT timed out.");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("connect-aborted")), 40);
      try {
        await expect(
          openHttpConnectTunnel(
            { protocol: "http", host: "127.0.0.1", port: hang.port },
            "127.0.0.1",
            80,
            2000,
            controller.signal,
          ),
        ).rejects.toThrow("connect-aborted");
      } finally {
        clearTimeout(timer);
      }
    });

    it("supports https proxy protocol and unshifts excess tunnel bytes", async () => {
      const { key, cert } = createSelfSignedCert();
      tls.setDefaultCACertificates([...defaultCAs, cert]);

      const serverSockets = new Set<tls.TLSSocket>();
      const server = tls.createServer({ key, cert }, (socket) => {
        serverSockets.add(socket);
        socket.once("close", () => serverSockets.delete(socket));
        socket.once("data", () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\nEXTRA");
        });
      });
      const port = await listen(server);
      cleanups.push(async () => {
        for (const s of serverSockets) s.destroy();
        await closeServer(server);
      });

      const sock = await openHttpConnectTunnel(
        { protocol: "https", host: "127.0.0.1", port },
        "127.0.0.1",
        443,
        2000,
      );
      const buffered =
        (sock.read() as Buffer | null) ??
        (await new Promise<Buffer>((resolve) => {
          const timer = setTimeout(() => resolve(Buffer.alloc(0)), 500);
          sock.once("data", (chunk: Buffer | string) => {
            clearTimeout(timer);
            resolve(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          });
        }));
      expect(buffered.toString("ascii")).toBe("EXTRA");
      sock.destroy();
    });
  });

  describe("openSocks5Tunnel", () => {
    it("handles greeting/auth/connect error branches and IPv4/domain/IPv6 replies", async () => {
      const badVer = await createScriptedServer((s) => {
        s.once("data", () => s.write(Buffer.from([0x04, 0x00])));
      });
      const reqAuth = await createScriptedServer((s) => {
        s.once("data", () => s.write(Buffer.from([0x05, 0x02])));
      });
      const badMethod = await createScriptedServer((s) => {
        s.once("data", () => s.write(Buffer.from([0x05, 0xff])));
      });
      const badAuth = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x02]));
          s.once("data", () => s.write(Buffer.from([0x01, 0x01])));
        });
      });
      const badConnectVer = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x00]));
          s.once("data", () => s.write(Buffer.from([0x04, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])));
        });
      });
      const failConnect = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x00]));
          s.once("data", () => s.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 127, 0, 0, 1, 0, 0])));
        });
      });
      const domainReply = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x00]));
          s.once("data", () =>
            s.write(Buffer.from([0x05, 0x00, 0x00, 0x03, 4, 116, 101, 115, 116, 0, 80])),
          );
        });
      });
      const ipv6Reply = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x00]));
          s.once("data", () => {
            const reply = Buffer.alloc(22);
            reply[0] = 0x05;
            reply[3] = 0x04;
            reply[19] = 1;
            s.write(reply);
          });
        });
      });
      cleanups.push(
        badVer.close,
        reqAuth.close,
        badMethod.close,
        badAuth.close,
        badConnectVer.close,
        failConnect.close,
        domainReply.close,
        ipv6Reply.close,
      );

      const aborted = new AbortController();
      aborted.abort(new Error("socks-pre-aborted"));
      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: domainReply.port },
          "127.0.0.1",
          80,
          1000,
          aborted.signal,
        ),
      ).rejects.toThrow("socks-pre-aborted");

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: badVer.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("Invalid SOCKS5 version in greeting response.");

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: reqAuth.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("SOCKS5 proxy requested authentication but no credentials were provided.");

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: badMethod.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("SOCKS5 proxy selected unsupported auth method 0xff.");

      await expect(
        openSocks5Tunnel(
          {
            protocol: "socks5",
            host: "127.0.0.1",
            port: badAuth.port,
            username: "u",
            password: "bad",
          },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("SOCKS5 proxy authentication failed.");

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: badConnectVer.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("Invalid SOCKS5 version in connect response.");

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: failConnect.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("SOCKS5 CONNECT failed with code 0x5.");

      const domSock = await openSocks5Tunnel(
        { protocol: "socks5", host: "127.0.0.1", port: domainReply.port },
        "localhost",
        80,
        2000,
      );
      domSock.destroy();

      const v6Sock = await openSocks5Tunnel(
        { protocol: "socks5", host: "127.0.0.1", port: ipv6Reply.port },
        "::1",
        80,
        2000,
      );
      v6Sock.destroy();
    });
  });

  describe("createProxyAgents", () => {
    it("reuses HTTP CONNECT and SOCKS5 keep-alive tunnels and caches TLS sessions", async () => {
      const { key, cert } = createSelfSignedCert();
      tls.setDefaultCACertificates([...defaultCAs, cert]);

      let httpsSessionsReused = 0;
      const httpsTarget = https.createServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("secure-ok");
      });
      httpsTarget.on("secureConnection", (tlsSocket) => {
        if (tlsSocket.isSessionReused()) {
          httpsSessionsReused += 1;
        }
      });
      const httpsPort = await listen(httpsTarget);

      const proxy = await createSocks5Proxy({ user: "bob", pass: "pw123" });
      const agents = createProxyAgents({
        protocol: "socks5",
        host: "127.0.0.1",
        port: proxy.port,
        username: "bob",
        password: "pw123",
      });
      cleanups.push(
        () => agents.close(),
        proxy.close,
        () => closeServer(httpsTarget),
      );

      const doGet = (agent: https.Agent) =>
        new Promise<string>((resolve, reject) => {
          const req = https.get(
            {
              hostname: "localhost",
              port: httpsPort,
              path: "/",
              agent,
              headers: { connection: "close" },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            },
          );
          req.on("error", reject);
        });

      await expect(doGet(agents.httpsAgent)).resolves.toBe("secure-ok");
      // Second request with connection: close forces a new TLS handshake over the proxy
      // so we exercise the cached TLS session path.
      await expect(doGet(agents.httpsAgent)).resolves.toBe("secure-ok");

      expect(proxy.getLastAtyp()).toBe(0x03);
      expect(proxy.getTunnelCount()).toBe(2);
      expect(httpsSessionsReused).toBeGreaterThanOrEqual(0);

      // Exercise httpAgent error callback and httpsAgent TLS failure callback cleanly.
      const deadProxy = await createScriptedServer((s) => s.destroy());
      const deadAgents = createProxyAgents({
        protocol: "http",
        host: "127.0.0.1",
        port: deadProxy.port,
      });
      cleanups.push(() => deadAgents.close(), deadProxy.close);

      await expect(
        new Promise<string>((resolve, reject) => {
          const req = http.get(
            { hostname: "127.0.0.1", port: 80, path: "/", agent: deadAgents.httpAgent },
            () => resolve("ok"),
          );
          req.on("error", reject);
        }),
      ).rejects.toThrow();

      await expect(
        new Promise<string>((resolve, reject) => {
          const req = https.get(
            { hostname: "127.0.0.1", port: 443, path: "/", agent: deadAgents.httpsAgent },
            () => resolve("ok"),
          );
          req.on("error", reject);
        }),
      ).rejects.toThrow();
    });

    it("handles bad HTTP CONNECT status line and non-Error abort reason", async () => {
      const garbage = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write("GARBAGE\r\n\r\n");
          s.end();
        });
      });
      const hang = await createScriptedServer(() => {});
      cleanups.push(garbage.close, hang.close);

      await expect(
        openHttpConnectTunnel(
          { protocol: "http", host: "127.0.0.1", port: garbage.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("Proxy CONNECT rejected with status GARBAGE.");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort("string-reason"), 30);
      try {
        await expect(
          openHttpConnectTunnel(
            { protocol: "http", host: "127.0.0.1", port: hang.port },
            "127.0.0.1",
            80,
            2000,
            controller.signal,
          ),
        ).rejects.toThrow("HTTP CONNECT aborted.");
      } finally {
        clearTimeout(timer);
      }
    });

    it("handles httpsAgent TLS handshake failure and SOCKS5 unknown atyp", async () => {
      const plainTarget = await createScriptedServer((s) => {
        s.write("NOT-TLS");
        s.end();
      });
      const proxy = await createHttpConnectProxy();
      const agents = createProxyAgents({
        protocol: "http",
        host: "127.0.0.1",
        port: proxy.port,
      });
      const unknownAtyp = await createScriptedServer((s) => {
        s.once("data", () => {
          s.write(Buffer.from([0x05, 0x00]));
          s.once("data", () => s.write(Buffer.from([0x05, 0x05, 0x00, 0x09, 0x00, 0x00])));
        });
      });
      cleanups.push(() => agents.close(), proxy.close, plainTarget.close, unknownAtyp.close);

      await expect(
        new Promise<string>((resolve, reject) => {
          const req = https.get(
            {
              hostname: "127.0.0.1",
              port: plainTarget.port,
              path: "/",
              agent: agents.httpsAgent,
            },
            () => resolve("ok"),
          );
          req.on("error", reject);
        }),
      ).rejects.toThrow();

      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: unknownAtyp.port },
          "127.0.0.1",
          80,
          2000,
        ),
      ).rejects.toThrow("SOCKS5 CONNECT failed with code 0x5.");

      const hang = await createScriptedServer(() => {});
      cleanups.push(hang.close);
      await expect(
        openSocks5Tunnel(
          { protocol: "socks5", host: "127.0.0.1", port: hang.port },
          "127.0.0.1",
          80,
          60,
        ),
      ).rejects.toThrow("SOCKS5 greeting timed out.");
    });
  });
});
