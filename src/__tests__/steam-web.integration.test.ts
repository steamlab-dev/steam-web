import { beforeEach, describe, expect, it } from "vitest";
import SteamWeb, { ERRORS, type Session } from "../index.js";

const refreshToken = process.env.REFRESH_TOKEN?.trim();
const accessToken = process.env.ACCESS_TOKEN?.trim();
const isExplicitIntegrationRun = process.env.npm_lifecycle_event === "test:integration";

const avatarUrl =
  "https://avatars.akamai.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg";

if (isExplicitIntegrationRun && !refreshToken && !accessToken) {
  throw new Error(
    "No Steam token found. Copy .env.example to .env and set REFRESH_TOKEN and/or ACCESS_TOKEN.",
  );
}

describe.skipIf(!accessToken)("SteamWeb integration tests (access_token)", () => {
  it("logs in with ACCESS_TOKEN and verifies the session", async () => {
    const s = new SteamWeb();
    const session = await s.login(accessToken as string);

    expect(session.steamid).toMatch(/^\d{17}$/);
    expect(session.cookies).toContain("steamLoginSecure=");
    expect(session.sessionid).toBeTruthy();

    const reused = new SteamWeb();
    await reused.setSession(session);
  });
});

describe.skipIf(!refreshToken)("SteamWeb integration tests (refresh_token)", () => {
  let hasFailed = false;
  let s: SteamWeb;
  let session: Session;

  beforeEach(({ skip }) => {
    if (hasFailed) {
      skip();
    }
  });

  it("Refresh_token should grant authentication", async () => {
    try {
      s = new SteamWeb();
      session = await s.login(refreshToken as string);
    } catch (err) {
      hasFailed = true;
      throw err;
    }
  });

  it("Re-use previous session", async () => {
    try {
      s = new SteamWeb();
      await s.setSession(session);
    } catch (err) {
      hasFailed = true;
      throw err;
    }
  });

  it("getFarmableGames() - should return FarmableGame[]", async () => {
    const farmData = await s.getFarmableGames();
    expect(Array.isArray(farmData)).toBe(true);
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
