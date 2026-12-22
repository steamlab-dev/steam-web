# steam-web

steam-web is a Node.js module to interact with steamcommunity.com. It provides an easy API to important account data that is otherwise hard to obtain programmatically without scraping it.

## Installation

```sh
npm i @steamlab/steam-web
```

## Features

- New steam login support (JWT)
- Login using access_token.
- Login using refresh_token.
- Re-use previous session.
- Proxy support via Node.js native `fetch` `dispatcher`.
- Built-in safeguards: atomic serialized `login()`/`setSession()`/`logout()`, `Retry-After` parsing on HTTP 429 (`SteamWebError.retryAfterSeconds`), HTTP 200 Steam error/maintenance page detection (`ERRORS.STEAM_ERROR`), badge pagination pacing (`pageDelayMs`, default `500` ms), and `Set-Cookie` tracking on `steamcommunity.com` responses.

## Usage

### connect directly

```javascript
import SteamWeb from "@steamlab/steam-web";

// these tokens are obtainable through the steam-client
const token = access_token || refresh_token;

const steamWeb = new SteamWeb();
const session = await steamWeb.login(token);
```

### connect through proxy (built-in, zero dependencies)

Pass the same `proxy` object shape used by `@steamlab/steam-client`. `steam-web` uses a lightweight built-in keep-alive tunnel dispatcher (`http`, `https`, and `socks5`) with zero runtime dependencies.

```javascript
import SteamWeb from "@steamlab/steam-web";

const steamWeb = new SteamWeb({
  proxy: {
    protocol: "socks5", // or "http" | "https"
    host: "proxy.example.com",
    port: 1080,
    username: "user", // optional
    password: "password", // optional
  },
});

try {
  const session = await steamWeb.login(token);
  const games = await steamWeb.getFarmableGames();
} finally {
  steamWeb.close(); // closes idle keep-alive proxy sockets (also supports `using`)
}
```

You can still pass a custom `dispatcher?: FetchDispatcher` (e.g. `undici`'s `ProxyAgent` or `fetch-socks`'s `socksDispatcher`) instead of `proxy`. Do not pass both `proxy` and `dispatcher`.

### Re-use previous session to skip login

```javascript
import SteamWeb from "@steamlab/steam-web";

// session is returned by login()
const steamWeb = new SteamWeb();
await steamWeb.setSession(session);
```

## Methods

```ts
  /**
   * Re-use a previous session, thus we don't have to login again
   */
  setSession(session: Session): Promise<void>;

  /**
   * Immediately closes idle keep-alive proxy sockets created from `options.proxy`.
   * Leaves caller-supplied `options.dispatcher` untouched and keeps session cookies.
   */
  close(): void;

  /**
   * Offline check (zero network traffic) for whether an unexpired session is currently loaded.
   */
  hasValidSession(): boolean;

  /**
   * Login to Steamcommunity.com
   * token: access_token or refresh_token
   */
  login(token: string, options?: RequestOptions): Promise<Session>;

  /**
   * Logout and destroy cookies
   */
  logout(options?: RequestOptions): Promise<void>;

  /**
   * Get games with cards left to farm (stops pagination early on page 1 when possible)
   */
  getFarmableGames(options?: RequestOptions): Promise<FarmableGame[]>;

  /**
   * Fetch card drop status for a single game via its lightweight gamecards page
   */
  getGameCardDrops(appId: number, options?: RequestOptions): Promise<FarmableGame | null>;

  /**
   * Get cards inventory
   */
  getCardsInventory(options?: RequestOptions): Promise<Item[]>;

  /**
   * Change account profile avatar from raw JPEG or PNG bytes (max 1024 kB).
   * Image format is validated from magic bytes.
   */
  changeAvatar(image: AvatarImage, options?: RequestOptions): Promise<string>;

  /**
   * Clear account's previous aliases
   */
  clearAliases(options?: RequestOptions): Promise<void>;

  /**
   * Change account's privacy settings.
   * All 6 privacy fields are required; `commentPermission` is optional and omitted
   * when not provided (`"friendsOnly"` = 0, `"public"` = 1, `"private"` = 2).
   */
  changePrivacy(settings: PrivacySettings, options?: RequestOptions): Promise<void>;

  /**
   * Get avatar frame
   */
  getAvatarFrame(options?: RequestOptions): Promise<string | null>;
```

## Testing

Unit tests run without network access or credentials:

```sh
npm test
```

Integration tests hit live `steamcommunity.com` endpoints and load tokens from `.env` using Node's built-in `--env-file-if-exists` flag (requires Node 22.12+):

```sh
cp .env.example .env
# Set REFRESH_TOKEN and/or ACCESS_TOKEN in .env
npm run test:integration
```

> **Note:** The `REFRESH_TOKEN` integration suite updates account privacy, avatar, and alias history, then logs out. Use a dedicated test account.
