import { afterAll, beforeEach, describe, expect, it } from "vitest";
import SteamWeb, {
  ERRORS,
  type FarmableGame,
  type ProxyConfiguration,
  type Session,
} from "../index.js";

const refreshToken = process.env.REFRESH_TOKEN?.trim();
const accessToken = process.env.ACCESS_TOKEN?.trim();
const isExplicitIntegrationRun = process.env.npm_lifecycle_event === "test:integration";

const avatarUrl =
  "https://avatars.akamai.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg";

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
    await s.changePrivacy("private");
  });

  it("changeAvatar() - should return url string", async () => {
    const result = await s.changeAvatar(avatarUrl);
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

    await expect(s.changePrivacy("public")).rejects.toMatchObject({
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

    await expect(s.changeAvatar(avatarUrl)).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });
  });
});
