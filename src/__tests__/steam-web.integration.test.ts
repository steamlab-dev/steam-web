import { deflateSync } from "node:zlib";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import SteamWeb, {
  ERRORS,
  type FarmableGame,
  type PrivacySettings,
  type ProxyConfiguration,
  type Session,
} from "../index.js";

const refreshToken = process.env.REFRESH_TOKEN?.trim();
const accessToken = process.env.ACCESS_TOKEN?.trim();
const isExplicitIntegrationRun = process.env.npm_lifecycle_event === "test:integration";

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const crcBuf = Buffer.alloc(4);
  const crcInput = Buffer.concat([typeBytes, data]);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function createSolidPng(
  width: number,
  height: number,
  rgb: readonly [number, number, number],
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type

  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Valid 184x184 PNG bytes matching Steam's full avatar dimensions without external fetches.
const sampleAvatarPng = createSolidPng(184, 184, [42, 114, 212]);

const privatePrivacySettings: PrivacySettings = {
  profile: "private",
  inventory: "private",
  gifts: "private",
  ownedGames: "private",
  playtime: "private",
  friendsList: "private",
  commentPermission: "private",
};

function readProxyFromEnv(): ProxyConfiguration | undefined {
  const protocol = process.env.PROXY_PROTOCOL?.trim();
  const host = process.env.PROXY_HOST?.trim();
  const portRaw = process.env.PROXY_PORT?.trim();
  if (!protocol || !host || !portRaw) {
    return undefined;
  }

  const username = process.env.PROXY_USERNAME?.trim();
  const password = process.env.PROXY_PASSWORD?.trim();
  return {
    protocol: protocol as ProxyConfiguration["protocol"],
    host,
    port: Number(portRaw),
    ...(username !== undefined && username !== "" && password !== undefined && password !== ""
      ? { username, password }
      : {}),
  };
}

const proxy = readProxyFromEnv();

if (isExplicitIntegrationRun && !refreshToken && !accessToken) {
  throw new Error(
    "No Steam token found. Copy .env.example to .env and set REFRESH_TOKEN and/or ACCESS_TOKEN.",
  );
}

describe.skipIf(!accessToken)("SteamWeb integration tests (access_token)", () => {
  it("logs in with ACCESS_TOKEN and verifies the session", async () => {
    const s = new SteamWeb(proxy ? { proxy } : undefined);
    const reused = new SteamWeb(proxy ? { proxy } : undefined);
    try {
      const session = await s.login(accessToken as string);

      expect(session.steamid).toMatch(/^\d{17}$/);
      expect(session.cookies).toContain("steamLoginSecure=");
      expect(session.sessionid).toBeTruthy();
      expect(s.hasValidSession()).toBe(true);

      await reused.setSession(session);
      expect(reused.hasValidSession()).toBe(true);
    } finally {
      s.close();
      reused.close();
    }
  });
});

describe.skipIf(!refreshToken)("SteamWeb integration tests (refresh_token)", () => {
  let hasFailed = false;
  let s: SteamWeb;
  let session: Session;
  let farmData: FarmableGame[] = [];

  afterAll(() => {
    s?.close();
  });

  beforeEach(({ skip }) => {
    if (hasFailed) {
      skip();
    }
  });

  it("Refresh_token should grant authentication", async () => {
    try {
      s = new SteamWeb(proxy ? { proxy } : undefined);
      session = await s.login(refreshToken as string);
      expect(s.hasValidSession()).toBe(true);
    } catch (err) {
      hasFailed = true;
      throw err;
    }
  });

  it("Re-use previous session", async () => {
    try {
      s?.close();
      s = new SteamWeb(proxy ? { proxy } : undefined);
      await s.setSession(session);
      expect(s.hasValidSession()).toBe(true);
    } catch (err) {
      hasFailed = true;
      throw err;
    }
  });

  it("getFarmableGames() - should return FarmableGame[]", async () => {
    farmData = await s.getFarmableGames();
    expect(Array.isArray(farmData)).toBe(true);
  });

  it("getGameCardDrops() - should return FarmableGame or null for a single game", async () => {
    const firstFarmable = farmData[0];
    const targetAppId = firstFarmable?.appId ?? 730;
    const cardDrops = await s.getGameCardDrops(targetAppId);

    if (firstFarmable) {
      expect(cardDrops).not.toBeNull();
      expect(cardDrops?.appId).toBe(targetAppId);
      expect(typeof cardDrops?.name).toBe("string");
      expect(cardDrops?.remainingCards).toBeGreaterThanOrEqual(0);
      expect(cardDrops?.playTime).toBeGreaterThanOrEqual(0);
      expect(cardDrops?.droppedCards).toBeGreaterThanOrEqual(0);
    } else {
      expect(
        cardDrops === null || (cardDrops.appId === targetAppId && cardDrops.remainingCards >= 0),
      ).toBe(true);
    }
  });

  it("getCardsInventory() - should return Item[]", async () => {
    const items = await s.getCardsInventory();
    expect(Array.isArray(items)).toBe(true);
  });

  it("getAvatarFrame() - should return string or null", async () => {
    const frame = await s.getAvatarFrame();
    expect(frame === null || typeof frame === "string").toBe(true);
  });

  it("changePrivacy()", async () => {
    await s.changePrivacy(privatePrivacySettings);
  });

  it("changeAvatar() - should return url string", async () => {
    const result = await s.changeAvatar(sampleAvatarPng);
    expect(result).toContain("https");
  });

  it("clearAliases() - should not fail", async () => {
    await s.clearAliases();
  });

  it("All methods should fail with NotLoggedIn after logout", async () => {
    await s.logout();
    expect(s.hasValidSession()).toBe(false);

    await expect(
      s.setSession({ steamid: session.steamid, sessionid: session.sessionid, cookies: "" }),
    ).rejects.toMatchObject({ name: "steam-web", message: ERRORS.NOT_LOGGEDIN });

    await expect(
      s.changePrivacy({
        profile: "public",
        inventory: "public",
        gifts: "public",
        ownedGames: "public",
        playtime: "public",
        friendsList: "public",
      }),
    ).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });

    await expect(s.getFarmableGames()).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });

    await expect(s.getGameCardDrops(730)).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });

    await expect(s.getCardsInventory()).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });

    await expect(s.clearAliases()).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });

    await expect(s.changeAvatar(sampleAvatarPng)).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });
  });
});
