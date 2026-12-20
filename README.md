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

## Usage

### connect directly

```javascript
import SteamWeb from "@steamlab/steam-web";

// these tokens are obtainable through the steam-client
const token = access_token || refresh_token;

const steamWeb = new SteamWeb();
const session = await steamWeb.login(token);
```

### connect through proxy

`steam-web` delegates proxy support to Node.js native `fetch` via the `dispatcher` option (zero runtime dependencies).

#### HTTP / HTTPS proxy (`undici`)

```javascript
import SteamWeb from "@steamlab/steam-web";
import { ProxyAgent } from "undici";

const dispatcher = new ProxyAgent("https://user:password@proxy.example.com:8443");

const steamWeb = new SteamWeb({ dispatcher });
const session = await steamWeb.login(token);
```

#### SOCKS5 proxy (`fetch-socks`)

Node's `fetch` and `undici`'s `ProxyAgent` do not support SOCKS5 natively. Pass a SOCKS-compatible `undici` dispatcher instead:

```javascript
import SteamWeb from "@steamlab/steam-web";
import { socksDispatcher } from "fetch-socks";

const dispatcher = socksDispatcher({
  type: 5,
  host: "proxy.example.com",
  port: 1080,
  userId: "user",
  password: "password",
});

const steamWeb = new SteamWeb({ dispatcher });
const session = await steamWeb.login(token);
```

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
   * Login to Steamcommunity.com
   * token: access_token or refresh_token
   */
  login(token: string): Promise<Session>;

  /**
   * Logout and destroy cookies
   */
  logout(): Promise<void>;

  /**
   * Get games with cards left to farm
   */
  getFarmableGames(): Promise<FarmableGame[]>;

  /**
   * Get cards inventory
   */
  getCardsInventory(): Promise<Item[]>;

  /**
   * Change account profile avatar
   */
  changeAvatar(avatarURL: string): Promise<string>;

  /**
   * Clear account's previous aliases
   */
  clearAliases(): Promise<void>;

  /**
   * Change account's privacy settings
   */
  changePrivacy(privacy: ProfilePrivacy): Promise<void>;

  /**
   * Get avatar frame
   */
  getAvatarFrame(): Promise<string | null>;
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
