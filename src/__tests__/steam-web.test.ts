import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeHtmlEntities, getAttr, hasClass, scanHtml } from "../html.js";
import SteamWeb, { ERRORS, type Session, SteamWebError } from "../index.js";

function createFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "EdDSA" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

const sampleSession: Session = {
  steamid: "76561197960410044",
  sessionid: "abcdef1234567890abcdef12",
  cookies: "sessionid=abcdef1234567890abcdef12; steamLoginSecure=token",
};

const avatarUrl =
  "https://avatars.akamai.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg";

async function createAuthenticatedInstance(): Promise<SteamWeb> {
  const s = new SteamWeb();
  await s.setSession(sampleSession);
  return s;
}

describe("HTML scanner", () => {
  it("scans nested, void, self-closing, and unclosed tags and unwinds at EOF", () => {
    const html =
      '<div class="outer"><br><img src="a.png" /><span class="inner">Hello</div><p>Unclosed';
    const opened: string[] = [];
    const closed: string[] = [];
    let innerText = "";
    let innerDepth = -1;

    scanHtml(html, {
      onOpen(tag, _as, _ae, cs, ce, depth) {
        opened.push(tag);
        if (hasClass(html, cs, ce, "inner")) {
          innerDepth = depth;
        }
        return undefined;
      },
      wantText: () => innerDepth !== -1,
      onText(text) {
        innerText += text;
        return undefined;
      },
      onClose(tag, depth) {
        closed.push(tag);
        if (depth === innerDepth) {
          innerDepth = -1;
        }
        return undefined;
      },
    });

    expect(opened).toEqual(["div", "br", "img", "span", "p"]);
    expect(innerText).toBe("Hello");
    expect(closed).toEqual(["span", "div", "p"]);
  });

  it("ignores tags inside script, style (including uppercase </SCRIPT>), and comments", () => {
    const html = `
      <!-- <div class="badge_row">comment</div> -->
      <script>const s = '<div class="badge_row">script</div>';</SCRIPT>
      <style>.x::after { content: '<div class="badge_row">style</div>'; }</style>
      <div class="badge_row">real</div>
    `;
    let rowCount = 0;
    let rowDepth = -1;
    let rowText = "";

    scanHtml(html, {
      onOpen(_tag, _as, _ae, cs, ce, depth) {
        if (hasClass(html, cs, ce, "badge_row")) {
          rowCount += 1;
          rowDepth = depth;
        }
        return undefined;
      },
      wantText: () => rowDepth !== -1,
      onText(text) {
        rowText += text;
        return undefined;
      },
      onClose(_tag, depth) {
        if (depth === rowDepth) {
          rowDepth = -1;
        }
        return undefined;
      },
    });

    expect(rowCount).toBe(1);
    expect(rowText).toBe("real");
  });

  it("parses double, single, unquoted, boolean attributes, and '>' inside quotes", () => {
    const html = `<a title="a > b" href="https://example.com?a=1&amp;b=2" class='one two' data-id=42 disabled>link</a>`;
    let result: {
      title: string | null;
      href: string | null;
      dataId: string | null;
      disabled: string | null;
      hasTwo: boolean;
    } | null = null;

    scanHtml(html, {
      onOpen(tag, as, ae, cs, ce) {
        if (tag === "a") {
          result = {
            title: getAttr(html, as, ae, "title"),
            href: getAttr(html, as, ae, "href"),
            dataId: getAttr(html, as, ae, "data-id"),
            disabled: getAttr(html, as, ae, "disabled"),
            hasTwo: hasClass(html, cs, ce, "two"),
          };
        }
        return undefined;
      },
    });

    expect(result).toEqual({
      title: "a > b",
      href: "https://example.com?a=1&b=2",
      dataId: "42",
      disabled: "",
      hasTwo: true,
    });
  });

  it("matches full class tokens only in hasClass", () => {
    const html = "badge_row badge_row_overlay";
    expect(hasClass(html, 0, html.length, "badge_row")).toBe(true);
    expect(hasClass(html, 0, html.length, "badge_row_overlay")).toBe(true);
    expect(hasClass(html, 0, html.length, "row")).toBe(false);
    expect(hasClass(html, 0, html.length, "badge")).toBe(false);
    expect(hasClass(html, -1, -1, "badge_row")).toBe(false);
  });

  it("decodes named, decimal, and hex HTML entities", () => {
    expect(decodeHtmlEntities("A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39; &#x27;F&#x27;")).toBe(
      "A & B <C> \"D\" 'E' 'F'",
    );
    expect(decodeHtmlEntities("Game&nbsp;&trade;&reg;&copy;")).toBe("Game\u00A0™®©");
  });

  it("supports early exit when a handler returns false", () => {
    const seen: string[] = [];
    scanHtml("<div><span></span><p></p></div>", {
      onOpen(tag) {
        seen.push(tag);
        if (tag === "span") return false;
        return undefined;
      },
    });
    expect(seen).toEqual(["div", "span"]);
  });

  it("handles malformed truncated input without looping", () => {
    expect(() => scanHtml('<div class="unclosed', {})).not.toThrow();
    expect(() => scanHtml("<!-- unclosed comment", {})).not.toThrow();
    expect(() => scanHtml("<script>unclosed script", {})).not.toThrow();
  });
});

describe("SteamWeb unit tests", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("constructs SteamWebError with name 'steam-web' and optional cause", () => {
    const cause = new Error("root cause");
    const err = new SteamWebError(ERRORS.NOT_LOGGEDIN, { cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SteamWebError);
    expect(err.name).toBe("steam-web");
    expect(err.message).toBe("NotLoggedIn");
    expect(err.cause).toBe(cause);
  });

  describe("login and token validation", () => {
    it("rejects malformed tokens, invalid sub (path traversal), missing aud, and expired tokens", async () => {
      const s = new SteamWeb();
      await expect(s.login("not-a-jwt")).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.INVALID_TOKEN,
      });

      await expect(s.login("a.!!!.c")).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.INVALID_TOKEN,
      });

      const traversalToken = createFakeJwt({
        sub: "../other",
        aud: ["web"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      await expect(s.login(traversalToken)).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.INVALID_TOKEN,
      });

      const wrongAudToken = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["client"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      await expect(s.login(wrongAudToken)).rejects.toMatchObject({
        name: "steam-web",
        message: "Token audience is not valid for web.",
      });

      const expiredToken = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["client", "web", "renew"],
        exp: Math.floor(Date.now() / 1000) - 60,
      });
      await expect(s.login(expiredToken)).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.TOKEN_EXPIRED,
      });
    });

    it("logs in with access_token (including base64url chars) without extra network calls", async () => {
      const token = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web", "derive"],
        exp: Math.floor(Date.now() / 1000) + 3600,
        note: "subjects?>>>???___---",
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const s = new SteamWeb();
      const session = await s.login(token);

      expect(session.steamid).toBe(sampleSession.steamid);
      expect(session.cookies).toContain(`sessionid=${session.sessionid}`);
      expect(session.cookies).toContain(
        `steamLoginSecure=${encodeURIComponent(`${sampleSession.steamid}||${token}`)}`,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("logs in with refresh_token via finalizelogin and settoken without extra /my call", async () => {
      const refreshToken = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["client", "web", "renew", "derive"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      const setTokenHeaders = new Headers();
      setTokenHeaders.append(
        "set-cookie",
        `steamLoginSecure=${sampleSession.steamid}%7C%7Cnewtoken; Path=/; Secure`,
      );

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              steamID: sampleSession.steamid,
              redir: "https://steamcommunity.com/login/home/?goto=",
              primary_domain: "store.steampowered.com",
              transfer_info: [
                {
                  url: "https://store.steampowered.com/login/settoken",
                  params: { nonce: "n1", auth: "a1" },
                },
                {
                  url: "https://steamcommunity.com/login/settoken",
                  params: { nonce: "n2", auth: "a2" },
                },
              ],
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ result: 1 }), { status: 200, headers: setTokenHeaders }),
        );

      const s = new SteamWeb();
      const session = await s.login(refreshToken);

      expect(session.steamid).toBe(sampleSession.steamid);
      expect(session.cookies).toContain("steamLoginSecure=");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://login.steampowered.com/jwt/finalizelogin");
      expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://steamcommunity.com/login/settoken");
    });
  });

  describe("setSession (offline validation)", () => {
    it("rejects invalid steamid before calling fetch", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const s = new SteamWeb();

      await expect(
        s.setSession({ steamid: "../../etc", sessionid: "abc", cookies: "" }),
      ).rejects.toMatchObject({ name: "steam-web", message: ERRORS.NOT_LOGGEDIN });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects missing steamLoginSecure cookie offline with NotLoggedIn", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const s = new SteamWeb();

      await expect(
        s.setSession({ steamid: sampleSession.steamid, sessionid: "abc", cookies: "foo=bar" }),
      ).rejects.toMatchObject({ name: "steam-web", message: ERRORS.NOT_LOGGEDIN });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("rejects expired embedded JWT inside steamLoginSecure offline with TokenExpired", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const expiredJwt = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web"],
        exp: Math.floor(Date.now() / 1000) - 10,
      });
      const encoded = encodeURIComponent(`${sampleSession.steamid}||${expiredJwt}`);
      const s = new SteamWeb();

      await expect(
        s.setSession({
          steamid: sampleSession.steamid,
          sessionid: "abc",
          cookies: `sessionid=abc; steamLoginSecure=${encoded}`,
        }),
      ).rejects.toMatchObject({ name: "steam-web", message: ERRORS.TOKEN_EXPIRED });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("accepts valid embedded JWT offline and replaces prior cookies", async () => {
      const validJwt = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const encoded = encodeURIComponent(`${sampleSession.steamid}||${validJwt}`);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("<div></div>", { status: 200 }));

      const s = new SteamWeb();
      await s.setSession({
        steamid: sampleSession.steamid,
        sessionid: "sess1",
        cookies: `stale=yes; extra=a==; steamLoginSecure=${encoded}`,
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      await s.setSession({
        steamid: sampleSession.steamid,
        sessionid: "sess2",
        cookies: `fresh=1; steamLoginSecure=${encoded}`,
      });
      expect(fetchSpy).not.toHaveBeenCalled();

      await s.getAvatarFrame();
      const replacedHeader =
        (fetchSpy.mock.calls[0]?.[1]?.headers as Headers | undefined)?.get("Cookie") ?? "";
      expect(replacedHeader).not.toContain("stale=");
      expect(replacedHeader).not.toContain("extra=");
      expect(replacedHeader).toContain("fresh=1");
      expect(replacedHeader).toContain("sessionid=sess2");
    });

    it("handles Set-Cookie Expires commas, '=' values, and Max-Age=0 deletion on login", async () => {
      const refreshToken = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["client", "web", "renew"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const headers = new Headers();
      headers.append(
        "set-cookie",
        "steamLoginSecure=76561197960410044%7C%7Cnew==; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; Secure",
      );
      headers.append("set-cookie", "stale=deleted; Max-Age=0; Path=/");

      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              steamID: sampleSession.steamid,
              redir: "https://steamcommunity.com/login/home/?goto=",
              primary_domain: "steamcommunity.com",
              transfer_info: [
                {
                  url: "https://steamcommunity.com/login/settoken",
                  params: { nonce: "n", auth: "a" },
                },
              ],
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ result: 1 }), { status: 200, headers }),
        );

      const s = new SteamWeb();
      const session = await s.login(refreshToken);
      expect(session.cookies).not.toContain("stale=");
      expect(session.cookies).toContain("steamLoginSecure=76561197960410044%7C%7Cnew==");
    });
  });

  it("logout posts to steamcommunity.com/login/logout/, clears session, and blocks further calls", async () => {
    const s = await createAuthenticatedInstance();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 302 }));

    await s.logout();

    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("https://steamcommunity.com/login/logout/");
    expect(init).toBeDefined();
    expect(init?.method).toBe("POST");
    expect(init?.body).toBeInstanceOf(URLSearchParams);
    const body = init?.body as URLSearchParams;
    expect(body.get("sessionid")).toBe(sampleSession.sessionid);

    await expect(s.getFarmableGames()).rejects.toMatchObject({
      name: "steam-web",
      message: ERRORS.NOT_LOGGEDIN,
    });
  });

  describe("getFarmableGames", () => {
    it("paginates badges HTML, includes 0-hour games, and skips non-game badges", async () => {
      const s = new SteamWeb({ pageDelayMs: 0 });
      await s.setSession(sampleSession);
      const page1 = `
        <html>
          <body>
            <a class="global_action_link">Profile</a>
            <a class="pagelink" href="?p=2">2</a>
            <div class="badge_row">
              <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/440/"></a>
              <div class="badge_title">Team\u00A0Fortress 2<span class="badge_view_details">View details</span></div>
              <div class="badge_title_stats_playtime">1,234.5 hrs on record</div>
              <div class="progress_info_bold">3 card drops remaining</div>
              <div class="card_drop_info_header">Card drops received: 2</div>
            </div>
            <div class="badge_row">
              <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/badges/1/"></a>
              <div class="badge_title">Community Badge</div>
              <div class="progress_info_bold">1 card remaining</div>
            </div>
          </body>
        </html>
      `;
      const page2 = `
        <html>
          <body>
            <a class="global_action_link">Profile</a>
            <div class="badge_row">
              <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/620/"></a>
              <div class="badge_title">Portal 2</div>
              <div class="badge_title_stats_playtime"></div>
              <div class="progress_info_bold">4 card drops remaining</div>
            </div>
          </body>
        </html>
      `;

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(page1, { status: 200 }))
        .mockResolvedValueOnce(new Response(page2, { status: 200 }));

      const games = await s.getFarmableGames();
      expect(games).toEqual([
        {
          name: "Team Fortress 2",
          appId: 440,
          playTime: 1234.5,
          remainingCards: 3,
          droppedCards: 2,
        },
        {
          name: "Portal 2",
          appId: 620,
          playTime: 0,
          remainingCards: 4,
          droppedCards: 0,
        },
      ]);
      expect(fetchSpy.mock.calls[0]?.[0]).toContain("/badges?l=english&p=1");
      expect(fetchSpy.mock.calls[1]?.[0]).toContain("/badges?l=english&p=2");
    });

    it("throws NotLoggedIn on login HTML, HTTP 401, and RateLimitExceeded on HTTP 429", async () => {
      const s = await createAuthenticatedInstance();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response('<a class="global_action_link">Login</a>', { status: 200 }),
        )
        .mockResolvedValueOnce(new Response("", { status: 429 }))
        .mockResolvedValueOnce(new Response("", { status: 401 }));

      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.RATE_LIMIT,
      });
      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
    });
  });

  describe("getAvatarFrame", () => {
    it("returns the frame image src when present and null when absent", async () => {
      const s = await createAuthenticatedInstance();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(
            '<div class="profile_avatar_frame"><img src="https://cdn.example/frame.png" /></div>',
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response("<div>no frame</div>", { status: 200 }));

      await expect(s.getAvatarFrame()).resolves.toBe("https://cdn.example/frame.png");
      await expect(s.getAvatarFrame()).resolves.toBeNull();
    });
  });

  describe("getCardsInventory", () => {
    it("uses the legacy /inventory/json endpoint and parses rgInventory/rgDescriptions", async () => {
      const s = await createAuthenticatedInstance();
      const response = {
        success: true,
        rgInventory: {
          a1: { id: "a1", classid: "100", instanceid: "200", amount: "1" },
          a2: { id: "a2", classid: "101", instanceid: "0", amount: "2" },
        },
        rgDescriptions: {
          "100_200": {
            classid: "100",
            instanceid: "200",
            icon_url: "icon1",
            name: "Card 1",
            type: "Trading Card",
            tradable: 1,
          },
          "101_0": {
            classid: "101",
            instanceid: "0",
            icon_url: "icon2",
            name: "Card 2",
            type: "Trading Card",
            tradable: 0,
          },
        },
      };

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify(response), { status: 200 }));

      const items = await s.getCardsInventory();
      expect(items).toEqual([
        {
          assetid: "a1",
          amount: "1",
          icon: "icon1",
          name: "Card 1",
          type: "Trading Card",
          tradable: true,
          contextId: "6",
        },
        {
          assetid: "a2",
          amount: "2",
          icon: "icon2",
          name: "Card 2",
          type: "Trading Card",
          tradable: false,
          contextId: "6",
        },
      ]);

      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        `https://steamcommunity.com/profiles/${sampleSession.steamid}/inventory/json/753/6`,
      );
    });

    it("returns [] for empty inventory and throws NotLoggedIn on 403 or private profile", async () => {
      const s = await createAuthenticatedInstance();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 403 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, Error: "This profile is private." }), {
            status: 200,
          }),
        );

      await expect(s.getCardsInventory()).resolves.toEqual([]);
      await expect(s.getCardsInventory()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
      await expect(s.getCardsInventory()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
    });
  });

  describe("changeAvatar", () => {
    it("rejects non-HTTP(S) URLs before calling fetch", async () => {
      const s = await createAuthenticatedInstance();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      await expect(s.changeAvatar("file:///etc/passwd")).rejects.toMatchObject({
        name: "steam-web",
        message: "Avatar URL must use HTTP or HTTPS.",
      });
      await expect(s.changeAvatar("not-a-url")).rejects.toMatchObject({
        name: "steam-web",
        message: "Invalid avatar URL.",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("does not forward Steam cookies to avatarURL and validates actual blob size in a single GET", async () => {
      const s = await createAuthenticatedInstance();
      const oversized = new Uint8Array(1024 * 1024 + 1);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(oversized, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );

      await expect(s.changeAvatar("https://example.com/big.png")).rejects.toMatchObject({
        name: "steam-web",
        message: "Image size should not be larger than 1024 kB.",
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const getInit = fetchSpy.mock.calls[0]?.[1];
      expect(getInit?.method).toBe("GET");
      expect((getInit?.headers as Headers | undefined)?.get("Cookie")).toBeNull();
    });

    it("aborts a chunked avatar stream exceeding 1024 kB before reading the full body", async () => {
      const s = await createAuthenticatedInstance();
      let pulls = 0;
      let cancelled = false;

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(300 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
      );

      await expect(s.changeAvatar("https://example.com/stream.png")).rejects.toMatchObject({
        name: "steam-web",
        message: "Image size should not be larger than 1024 kB.",
      });
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThanOrEqual(5);
    });

    it("downloads and uploads a valid avatar in 2 requests (GET + POST)", async () => {
      const s = await createAuthenticatedInstance();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/jpeg", "content-length": "3" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              images: {
                "0": "https://cdn.example/0.jpg",
                full: "https://cdn.example/full.jpg",
                medium: "https://cdn.example/med.jpg",
              },
              success: true,
              hash: "abc",
              message: "",
            }),
            { status: 200 },
          ),
        );

      const result = await s.changeAvatar(avatarUrl);
      expect(result).toBe("https://cdn.example/full.jpg");
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      const uploadInit = fetchSpy.mock.calls[1]?.[1];
      expect(uploadInit?.method).toBe("POST");
      expect(uploadInit?.body).toBeInstanceOf(FormData);
      const form = uploadInit?.body as FormData;
      expect(form.get("filename")).toBe("avatar.jpg");
      expect(form.get("doSub")).toBe("1");
      expect(form.get("json")).toBe("1");
    });
  });

  describe("clearAliases and changePrivacy", () => {
    it("parses JSON responses safely and rejects invalid HTML responses with NotLoggedIn", async () => {
      const s = await createAuthenticatedInstance();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response('{ "success" : 1 }', { status: 200 }))
        .mockResolvedValueOnce(new Response("<html>login</html>", { status: 200 }))
        .mockResolvedValueOnce(new Response('{"success":true}', { status: 200 }))
        .mockResolvedValueOnce(new Response('{"success":0}', { status: 200 }));

      await expect(s.clearAliases()).resolves.toBeUndefined();
      await expect(s.clearAliases()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });

      await expect(s.changePrivacy("private")).resolves.toBeUndefined();
      await expect(s.changePrivacy("public")).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
    });
  });

  describe("bandwidth optimizations, redirects, and lifecycle", () => {
    it("stops pagination on page 1 when 0 farmable games or a 0-drop game badge is found", async () => {
      const s = await createAuthenticatedInstance();
      const emptyPage1 = `
        <html><body>
          <a class="global_action_link">Profile</a>
          <a class="pagelink" href="?p=2">2</a>
          <div class="badge_row">
            <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/badges/1/"></a>
            <div class="badge_title">Years of Service</div>
          </div>
        </body></html>
      `;
      const fetchSpy1 = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(emptyPage1, { status: 200 }));

      await expect(s.getFarmableGames()).resolves.toEqual([]);
      expect(fetchSpy1).toHaveBeenCalledTimes(1);

      vi.restoreAllMocks();
      const mixedPage1 = `
        <html><body>
          <a class="global_action_link">Profile</a>
          <a class="pagelink" href="?p=2">2</a>
          <div class="badge_row">
            <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/440/"></a>
            <div class="badge_title">Team Fortress 2</div>
            <div class="badge_title_stats_playtime">5.0 hrs on record</div>
            <div class="progress_info_bold">2 card drops remaining</div>
          </div>
          <div class="badge_row">
            <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/570/"></a>
            <div class="badge_title">Dota 2</div>
            <div class="progress_info_bold">No card drops remaining</div>
          </div>
        </body></html>
      `;
      const fetchSpy2 = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(mixedPage1, { status: 200 }));

      const games = await s.getFarmableGames();
      expect(games).toHaveLength(1);
      expect(games[0]?.appId).toBe(440);
      expect(fetchSpy2).toHaveBeenCalledTimes(1);
    });

    it("fails fast on 302 redirect to /login and follows same-origin vanity redirects", async () => {
      const s = await createAuthenticatedInstance();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://steamcommunity.com/login/home/?goto=%2Fbadges" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "/id/myvanity/badges?l=english&p=1" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(`<html><body><a class="global_action_link">Profile</a></body></html>`, {
            status: 200,
          }),
        );

      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      await expect(s.getFarmableGames()).resolves.toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(fetchSpy.mock.calls[2]?.[0]).toBe(
        "https://steamcommunity.com/id/myvanity/badges?l=english&p=1",
      );
    });

    it("converts POST to GET without body on 302 redirect", async () => {
      const s = await createAuthenticatedInstance();
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { location: "https://steamcommunity.com/profiles/76561197960410044/ok" },
          }),
        )
        .mockResolvedValueOnce(new Response('{"success":1}', { status: 200 }));

      await expect(s.changePrivacy("private")).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const redirectedInit = fetchSpy.mock.calls[1]?.[1];
      expect(redirectedInit?.method).toBe("GET");
      expect(redirectedInit?.body).toBeUndefined();
    });

    it("fetches single-game card drops via getGameCardDrops and validates appId", async () => {
      const s = await createAuthenticatedInstance();
      await expect(s.getGameCardDrops(0)).rejects.toThrow("Invalid appId.");
      await expect(s.getGameCardDrops(-5)).rejects.toThrow("Invalid appId.");

      const farmableHtml = `
        <html><body>
          <a class="global_action_link">Profile</a>
          <div class="badge_title">Portal 2<span class="badge_view_details">View</span></div>
          <div class="badge_title_stats_playtime">3.2 hrs on record</div>
          <div class="progress_info_bold">1 card drop remaining</div>
          <div class="card_drop_info_header">Card drops received: 3</div>
        </body></html>
      `;
      const doneHtml = `
        <html><body>
          <a class="global_action_link">Profile</a>
          <div class="badge_title">Half-Life 2</div>
          <div class="badge_title_stats_playtime">12.0 hrs on record</div>
          <div class="progress_info_bold">No card drops remaining</div>
        </body></html>
      `;
      const noCardsHtml = `
        <html><body>
          <a class="global_action_link">Profile</a>
          <div class="badge_title">Some App</div>
        </body></html>
      `;

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(farmableHtml, { status: 200 }))
        .mockResolvedValueOnce(new Response(doneHtml, { status: 200 }))
        .mockResolvedValueOnce(new Response(noCardsHtml, { status: 200 }));

      await expect(s.getGameCardDrops(620)).resolves.toEqual({
        name: "Portal 2",
        appId: 620,
        playTime: 3.2,
        remainingCards: 1,
        droppedCards: 3,
      });
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        `https://steamcommunity.com/profiles/${sampleSession.steamid}/gamecards/620?l=english`,
      );

      await expect(s.getGameCardDrops(220)).resolves.toEqual({
        name: "Half-Life 2",
        appId: 220,
        playTime: 12,
        remainingCards: 0,
        droppedCards: 0,
      });
      await expect(s.getGameCardDrops(999)).resolves.toBeNull();
    });

    it("reports hasValidSession offline and honors AbortSignal on requests", async () => {
      const s = new SteamWeb();
      expect(s.hasValidSession()).toBe(false);

      const validJwt = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      await s.setSession({
        steamid: sampleSession.steamid,
        sessionid: "sess1",
        cookies: `steamLoginSecure=${encodeURIComponent(`${sampleSession.steamid}||${validJwt}`)}`,
      });
      expect(s.hasValidSession()).toBe(true);

      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
        if (init?.signal?.aborted) {
          throw init.signal.reason;
        }
        return new Response("<div></div>", { status: 200 });
      });
      await expect(s.getFarmableGames({ signal: controller.signal })).rejects.toThrow("cancelled");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("rejects specifying both proxy and dispatcher and closes owned proxy without clearing session", async () => {
      const fakeDispatcher = { dispatch: vi.fn() };
      expect(
        () =>
          new SteamWeb({
            proxy: { protocol: "http", host: "127.0.0.1", port: 8080 },
            dispatcher: fakeDispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
          }),
      ).toThrow("Cannot specify both proxy and dispatcher options.");

      const s = new SteamWeb({ proxy: { protocol: "socks5", host: "127.0.0.1", port: 1080 } });
      await s.setSession(sampleSession);
      expect(s.hasValidSession()).toBe(true);
      s.close();
      expect(s.hasValidSession()).toBe(true);
      s[Symbol.dispose]();
    });
  });

  describe("safeguards", () => {
    it("leaves instance unauthenticated when login() fails and checks cookies/expiry in requireAuthenticated", async () => {
      const refreshToken = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web", "renew"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, error: 5 }), { status: 200 }),
      );

      const s = new SteamWeb();
      await expect(s.login(refreshToken)).rejects.toThrow("Steam login failed with EResult 5.");
      expect(s.hasValidSession()).toBe(false);
      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.NOT_LOGGEDIN,
      });
    });

    it("serializes concurrent login/setSession/logout calls cleanly", async () => {
      const s = new SteamWeb();
      const validJwt = createFakeJwt({
        sub: sampleSession.steamid,
        aud: ["web"],
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 302 }));

      await Promise.all([s.login(validJwt), s.logout()]);
      expect(s.hasValidSession()).toBe(false);
    });

    it("throws SteamCommunityError on HTTP 200 error/maintenance pages and empty bodies", async () => {
      const s = await createAuthenticatedInstance();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response('<div class="error_ctn"><h3>Sorry!</h3></div>', { status: 200 }),
        )
        .mockResolvedValueOnce(
          new Response('<div class="profile_fatalerror">Error</div>', { status: 200 }),
        )
        .mockResolvedValueOnce(
          new Response(
            '<div id="message"><h2>An error was encountered while processing</h2></div>',
            {
              status: 200,
            },
          ),
        )
        .mockResolvedValueOnce(new Response("   ", { status: 200 }));

      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.STEAM_ERROR,
      });
      await expect(s.getGameCardDrops(440)).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.STEAM_ERROR,
      });
      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.STEAM_ERROR,
      });
      await expect(s.getFarmableGames()).rejects.toMatchObject({
        name: "steam-web",
        message: ERRORS.STEAM_ERROR,
      });
    });

    it("parses Retry-After (seconds and HTTP-date) on HTTP 429 responses", async () => {
      const s = await createAuthenticatedInstance();
      const futureDate = new Date(Date.now() + 90_000).toUTCString();
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("", { status: 429, headers: { "retry-after": "120" } }))
        .mockResolvedValueOnce(
          new Response("", { status: 429, headers: { "retry-after": futureDate } }),
        );

      await expect(s.getFarmableGames()).rejects.toMatchObject({
        message: ERRORS.RATE_LIMIT,
        statusCode: 429,
        retryAfterSeconds: 120,
      });

      let secondError: unknown;
      try {
        await s.getFarmableGames();
      } catch (err) {
        secondError = err;
      }
      expect(secondError).toBeInstanceOf(SteamWebError);
      expect((secondError as SteamWebError).statusCode).toBe(429);
      expect((secondError as SteamWebError).retryAfterSeconds).toBeGreaterThanOrEqual(89);
      expect((secondError as SteamWebError).retryAfterSeconds).toBeLessThanOrEqual(91);
    });

    it("paces multi-page getFarmableGames requests by pageDelayMs", async () => {
      vi.useFakeTimers();
      try {
        const s = new SteamWeb({ pageDelayMs: 250 });
        await s.setSession(sampleSession);
        const page1 = `
          <html><body>
            <a class="global_action_link">Profile</a>
            <a class="pagelink" href="?p=2">2</a>
            <div class="badge_row">
              <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/440/"></a>
              <div class="badge_title">TF2</div>
              <div class="progress_info_bold">1 card drop remaining</div>
            </div>
          </body></html>
        `;
        const page2 = `
          <html><body>
            <a class="global_action_link">Profile</a>
            <div class="badge_row">
              <a class="badge_row_overlay" href="https://steamcommunity.com/profiles/76561197960410044/gamecards/620/"></a>
              <div class="badge_title">Portal 2</div>
              <div class="progress_info_bold">1 card drop remaining</div>
            </div>
          </body></html>
        `;
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockResolvedValueOnce(new Response(page1, { status: 200 }))
          .mockResolvedValueOnce(new Response(page2, { status: 200 }));

        const promise = s.getFarmableGames();
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(200);
        const games = await promise;
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(games).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("applies Set-Cookie updates from subsequent steamcommunity.com responses only", async () => {
      const s = await createAuthenticatedInstance();
      const updatedHeaders = new Headers();
      updatedHeaders.append("set-cookie", "sessionid=newsession999; Path=/");

      const extHeaders = new Headers({
        "content-type": "image/png",
        "set-cookie": "sessionid=evil999; Path=/",
      });

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(
          new Response('<a class="global_action_link">Profile</a>', {
            status: 200,
            headers: updatedHeaders,
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: extHeaders }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ success: true, images: { full: "https://cdn.example/a.png" } }),
            { status: 200 },
          ),
        );

      await s.getFarmableGames();
      await s.changeAvatar(avatarUrl);

      const uploadBody = fetchSpy.mock.calls[2]?.[1]?.body as FormData;
      expect(uploadBody.get("sessionid")).toBe("newsession999");
    });

    it("removes Cookie header on same-origin redirect when Set-Cookie clears all cookies", async () => {
      const s = await createAuthenticatedInstance();
      const clearHeaders = new Headers({
        location: "https://steamcommunity.com/profiles/76561197960410044/badges?l=english&p=1",
      });
      clearHeaders.append("set-cookie", "steamLoginSecure=deleted; Max-Age=0; Path=/");
      clearHeaders.append("set-cookie", "sessionid=deleted; Max-Age=0; Path=/");

      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: clearHeaders }))
        .mockResolvedValueOnce(
          new Response('<a class="global_action_link">Profile</a>', { status: 200 }),
        );

      await s.getFarmableGames();

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const secondHeaders = fetchSpy.mock.calls[1]?.[1]?.headers as Headers | undefined;
      expect(secondHeaders?.has("Cookie")).toBe(false);
      expect(s.hasValidSession()).toBe(false);
    });
  });
});
