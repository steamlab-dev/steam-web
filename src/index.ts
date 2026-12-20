import { randomBytes } from "node:crypto";

import {
  assertCookieNotExpired,
  assertValidSteamId,
  decodeSteamJwt,
  ERRORS,
  parseAvatarFrame,
  parseBadgesPage,
  parseInventoryItems,
  parseJsonSafely,
} from "./parsers.js";
import SteamWebError from "./SteamWebError.js";
import type {
  AjaxResponse,
  AvatarUploadResponse,
  FarmableGame,
  FetchDispatcher,
  FinalizeloginRes,
  InventoryResponse,
  Item,
  Options,
  ProfilePrivacy,
  Session,
} from "./types.js";

export type {
  AjaxResponse,
  AvatarUploadResponse,
  FarmableGame,
  FetchDispatcher,
  FetchOptions,
  FinalizeloginRes,
  InventoryAsset,
  InventoryDescription,
  InventoryResponse,
  Item,
  Notifications,
  Options,
  Payload,
  ProfilePrivacy,
  Session,
} from "./types.js";
export { ERRORS, SteamWebError };

const STEAM_COMMUNITY_ORIGIN = "https://steamcommunity.com";
const STEAM_LOGIN_ORIGIN = "https://login.steampowered.com";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_AVATAR_BYTES = 1024 * 1024;
const INVENTORY_APP_ID = "753";
const INVENTORY_CONTEXT_ID = "6";

const PRIVACY_LEVELS: Record<ProfilePrivacy, number> = {
  public: 3,
  friendsOnly: 2,
  private: 1,
};

interface InternalRequestInit extends RequestInit {
  includeAuth?: boolean;
  referer?: string;
}

export default class SteamWeb {
  private steamid = "";
  private sessionid = randomBytes(12).toString("hex");
  private readonly cookies = new Map<string, string>();
  private cookieHeader = "";
  private readonly dispatcher?: FetchDispatcher;
  private readonly timeoutMs: number;

  constructor(private readonly options?: Options) {
    this.dispatcher = this.options?.dispatcher;
    this.timeoutMs = this.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Re-use a previous session offline (no network request).
   * Validates `steamid`, presence of `steamLoginSecure`, and embedded JWT expiry if present.
   */
  async setSession(session: Session): Promise<void> {
    assertValidSteamId(session.steamid);
    this.steamid = session.steamid;
    this.sessionid = session.sessionid;
    this.loadCookieHeader(session.cookies);

    if (session.sessionid && !this.cookies.has("sessionid")) {
      this.setCookie("sessionid", session.sessionid);
    }

    const steamLoginSecure = this.cookies.get("steamLoginSecure");
    if (!steamLoginSecure) {
      this.clearCookies();
      this.steamid = "";
      throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
    }

    try {
      assertCookieNotExpired(steamLoginSecure);
    } catch (error) {
      this.clearCookies();
      this.steamid = "";
      throw error;
    }
  }

  /**
   * Login to Steamcommunity.com
   * token: access_token or refresh_token
   */
  async login(token: string): Promise<Session> {
    const { payload, tokenType } = decodeSteamJwt(token);
    this.steamid = payload.sub;
    this.sessionid = randomBytes(12).toString("hex");
    this.clearCookies();

    if (tokenType === "access") {
      await this.loginWithAccessToken(token);
    } else {
      await this.loginWithRefreshToken(token);
    }

    return {
      cookies: this.cookieHeader,
      sessionid: this.sessionid,
      steamid: this.steamid,
    };
  }

  /**
   * Logout and destroy cookies
   */
  async logout(): Promise<void> {
    const params = new URLSearchParams({ sessionid: this.sessionid });

    try {
      const res = await this.request(`${STEAM_COMMUNITY_ORIGIN}/login/logout/`, {
        method: "POST",
        body: params,
        redirect: "manual",
        referer: `${STEAM_COMMUNITY_ORIGIN}/`,
      });
      this.discardBody(res);
    } finally {
      this.clearCookies();
      this.steamid = "";
      this.sessionid = randomBytes(12).toString("hex");
    }
  }

  /**
   * Get games with cards left to farm
   */
  async getFarmableGames(): Promise<FarmableGame[]> {
    this.requireAuthenticated();

    const games: FarmableGame[] = [];
    let page = 1;
    let totalPages = 1;

    while (page <= totalPages) {
      const url = `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/badges?l=english&p=${page}`;
      const res = await this.request(url);
      this.validateRes(res);
      const html = await res.text();

      const beforeCount = games.length;
      const parsed = parseBadgesPage(html, games);

      if (page === 1) {
        totalPages = parsed.totalPages;
      } else if (games.length === beforeCount) {
        // Steam orders badges with remaining card drops first.
        break;
      }

      page += 1;
    }

    return games;
  }

  /**
   * Get avatar frame
   */
  async getAvatarFrame(): Promise<string | null> {
    this.requireAuthenticated();

    const url = `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}`;
    const res = await this.request(url);
    this.validateRes(res);
    const html = await res.text();

    return parseAvatarFrame(html);
  }

  /**
   * Get cards inventory
   */
  async getCardsInventory(): Promise<Item[]> {
    this.requireAuthenticated();

    const url = `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/inventory/json/${INVENTORY_APP_ID}/${INVENTORY_CONTEXT_ID}`;
    const res = await this.request(url);
    if (res.status === 403) {
      this.discardBody(res);
      throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
    }
    this.validateRes(res);

    const text = await res.text();
    const data = parseJsonSafely<InventoryResponse>(text);
    if (!data) {
      throw new SteamWebError("Invalid inventory response from Steam.");
    }

    if (!data.success) {
      if (data.Error === "This profile is private.") {
        throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
      }
      throw new SteamWebError(data.Error ?? "Failed to fetch cards inventory.");
    }

    return parseInventoryItems(data, INVENTORY_CONTEXT_ID);
  }

  /**
   * Change account profile avatar
   */
  async changeAvatar(avatarURL: string): Promise<string> {
    this.requireAuthenticated();

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(avatarURL);
    } catch (error) {
      throw new SteamWebError("Invalid avatar URL.", { cause: error });
    }

    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new SteamWebError("Avatar URL must use HTTP or HTTPS.");
    }

    // Download image directly in a single GET without forwarding Steam credentials.
    // Headers and streamed bytes are validated incrementally to avoid buffering >1 MB.
    const imageRes = await this.request(parsedUrl.toString(), {
      method: "GET",
      includeAuth: false,
    });

    if (!imageRes.ok) {
      this.discardBody(imageRes);
      throw new SteamWebError(`Failed to fetch avatar image (HTTP ${imageRes.status}).`);
    }

    const contentType = imageRes.headers.get("content-type")?.toLowerCase() ?? "";
    const imageMeta = this.getImageTypeMeta(contentType);
    if (!imageMeta) {
      this.discardBody(imageRes);
      throw new SteamWebError("URL does not contain a JPEG or PNG image.");
    }

    const contentLength = imageRes.headers.get("content-length");
    if (contentLength) {
      const byteLength = Number.parseInt(contentLength, 10);
      if (Number.isFinite(byteLength) && byteLength > MAX_AVATAR_BYTES) {
        this.discardBody(imageRes);
        throw new SteamWebError("Image size should not be larger than 1024 kB.");
      }
    }

    const blob = await this.readBoundedImageBlob(imageRes, contentType);

    const form = new FormData();
    form.append("name", "avatar");
    form.append("filename", imageMeta.filename);
    form.append("avatar", blob, imageMeta.filename);
    form.append("type", "player_avatar_image");
    form.append("sId", this.steamid);
    form.append("sessionid", this.sessionid);
    form.append("doSub", "1");
    form.append("json", "1");

    const uploadRes = await this.request(`${STEAM_COMMUNITY_ORIGIN}/actions/FileUploader/`, {
      method: "POST",
      body: form,
      referer: `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/edit/avatar`,
    });
    this.validateRes(uploadRes);
    const text = await uploadRes.text();

    const json = parseJsonSafely<AvatarUploadResponse>(text);
    if (json?.success !== true || !json.images?.full) {
      throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
    }

    return json.images.full;
  }

  /**
   * Clear account's previous aliases
   */
  async clearAliases(): Promise<void> {
    this.requireAuthenticated();

    const url = `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/ajaxclearaliashistory/`;
    const params = new URLSearchParams({ sessionid: this.sessionid });

    const res = await this.request(url, {
      method: "POST",
      body: params,
      referer: `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/`,
    });
    this.validateRes(res);
    const text = await res.text();

    this.assertAjaxSuccess(text);
  }

  /**
   * Change account's privacy settings
   */
  async changePrivacy(privacy: ProfilePrivacy): Promise<void> {
    this.requireAuthenticated();

    const url = `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/ajaxsetprivacy/`;
    const settings = {
      PrivacyProfile: PRIVACY_LEVELS[privacy],
      PrivacyInventory: 3,
      PrivacyInventoryGifts: 3,
      PrivacyOwnedGames: 3,
      PrivacyPlaytime: 3,
      PrivacyFriendsList: 3,
    };

    const form = new FormData();
    form.append("sessionid", this.sessionid);
    form.append("Privacy", JSON.stringify(settings));
    form.append("eCommentPermission", "1");

    const res = await this.request(url, {
      method: "POST",
      body: form,
      referer: `${STEAM_COMMUNITY_ORIGIN}/profiles/${this.steamid}/edit/settings`,
    });
    this.validateRes(res);
    const text = await res.text();

    this.assertAjaxSuccess(text);
  }

  /**
   * Login to Steam with refresh_token via /jwt/finalizelogin and transfer_info
   */
  private async loginWithRefreshToken(refreshToken: string): Promise<void> {
    let form = new FormData();
    form.append("nonce", refreshToken);
    form.append("sessionid", this.sessionid);
    form.append("redir", `${STEAM_COMMUNITY_ORIGIN}/login/home/?goto=`);

    const finalizeRes = await this.request(`${STEAM_LOGIN_ORIGIN}/jwt/finalizelogin`, {
      method: "POST",
      body: form,
      referer: `${STEAM_COMMUNITY_ORIGIN}/`,
    });
    this.validateRes(finalizeRes);

    const finalizeBody = parseJsonSafely<FinalizeloginRes>(await finalizeRes.text());
    if (!finalizeBody || finalizeBody.success === false) {
      throw new SteamWebError(
        finalizeBody?.error !== undefined
          ? `Steam login failed with EResult ${finalizeBody.error}.`
          : "Invalid response from Steam finalizelogin.",
      );
    }

    const transfer =
      finalizeBody.transfer_info.find((entry) => {
        try {
          return new URL(entry.url).hostname === "steamcommunity.com";
        } catch {
          return false;
        }
      }) ?? finalizeBody.transfer_info[0];

    if (!transfer) {
      throw new SteamWebError("Steam finalizelogin response did not include transfer_info.");
    }

    form = new FormData();
    form.append("nonce", transfer.params.nonce);
    form.append("auth", transfer.params.auth);
    form.append("steamID", this.steamid);

    const transferRes = await this.request(transfer.url, {
      method: "POST",
      body: form,
      referer: `${STEAM_COMMUNITY_ORIGIN}/`,
    });
    this.validateRes(transferRes);

    const transferBody = parseJsonSafely<{ result?: number }>(await transferRes.text());
    if (transferBody?.result !== 1) {
      throw new SteamWebError(
        transferBody?.result !== undefined
          ? `Steam token transfer failed with EResult ${transferBody.result}.`
          : "Invalid response from Steam settoken.",
      );
    }

    const setCookies = transferRes.headers.getSetCookie();
    if (!setCookies.some((cookie) => cookie.includes("steamLoginSecure="))) {
      throw new SteamWebError("Steam did not return a steamLoginSecure cookie.");
    }

    this.setCookie("sessionid", this.sessionid);
    this.applySetCookies(setCookies);
  }

  /**
   * Login to Steam with access_token
   */
  private async loginWithAccessToken(accessToken: string): Promise<void> {
    const value = encodeURIComponent(`${this.steamid}||${accessToken}`);
    this.cookies.set("sessionid", this.sessionid);
    this.cookies.set("steamLoginSecure", value);
    this.rebuildCookieHeader();
  }

  private async readBoundedImageBlob(res: Response, contentType: string): Promise<Blob> {
    if (!res.body) {
      const blob = await res.blob();
      if (blob.size > MAX_AVATAR_BYTES) {
        throw new SteamWebError("Image size should not be larger than 1024 kB.");
      }
      return blob;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_AVATAR_BYTES) {
        await reader.cancel();
        throw new SteamWebError("Image size should not be larger than 1024 kB.");
      }
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }

    return new Blob(chunks, { type: contentType });
  }

  private setCookie(name: string, value: string): void {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    this.cookies.set(trimmedName, value);
    this.rebuildCookieHeader();
  }

  private clearCookies(): void {
    this.cookies.clear();
    this.cookieHeader = "";
  }

  private loadCookieHeader(cookieHeader: string): void {
    this.cookies.clear();
    if (!cookieHeader) {
      this.cookieHeader = "";
      return;
    }

    for (const part of cookieHeader.split(";")) {
      const eqIndex = part.indexOf("=");
      if (eqIndex === -1) continue;
      const name = part.slice(0, eqIndex).trim();
      if (!name) continue;
      this.cookies.set(name, part.slice(eqIndex + 1));
    }

    this.rebuildCookieHeader();
  }

  private applySetCookies(setCookies: string[]): void {
    let changed = false;

    for (const header of setCookies) {
      const semiIndex = header.indexOf(";");
      const pair = semiIndex === -1 ? header : header.slice(0, semiIndex);
      const eqIndex = pair.indexOf("=");
      if (eqIndex === -1) continue;

      const name = pair.slice(0, eqIndex).trim();
      const value = pair.slice(eqIndex + 1);
      if (!name) continue;

      const tail = semiIndex === -1 ? "" : header.slice(semiIndex + 1).toLowerCase();
      if (value === "deleted" || tail.includes("max-age=0") || tail.includes("max-age=-")) {
        if (this.cookies.delete(name)) changed = true;
      } else {
        this.cookies.set(name, value);
        changed = true;
      }
    }

    if (changed) {
      this.rebuildCookieHeader();
      const updatedSessionId = this.cookies.get("sessionid");
      if (updatedSessionId) {
        this.sessionid = updatedSessionId;
      }
    }
  }

  private rebuildCookieHeader(): void {
    let out = "";
    for (const [name, value] of this.cookies) {
      out = out ? `${out}; ${name}=${value}` : `${name}=${value}`;
    }
    this.cookieHeader = out;
  }

  private discardBody(res: Response): void {
    void res.body?.cancel().catch(() => {});
  }

  private getImageTypeMeta(contentType: string): { filename: string } | null {
    if (contentType.includes("image/jpeg")) {
      return { filename: "avatar.jpg" };
    }
    if (contentType.includes("image/png")) {
      return { filename: "avatar.png" };
    }
    return null;
  }

  private assertAjaxSuccess(text: string): void {
    const json = parseJsonSafely<AjaxResponse>(text);
    if (!json || (json.success !== 1 && json.success !== true)) {
      throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
    }
  }

  private requireAuthenticated(): void {
    assertValidSteamId(this.steamid);
  }

  private async request(url: string, init: InternalRequestInit = {}): Promise<Response> {
    const { includeAuth = true, referer, headers: customHeaders, signal, ...rest } = init;
    const headers = new Headers(customHeaders);
    headers.set("User-Agent", USER_AGENT);

    if (includeAuth) {
      if (this.cookieHeader) {
        headers.set("Cookie", this.cookieHeader);
      }
      const method = rest.method?.toUpperCase();
      if (method && method !== "GET" && method !== "HEAD") {
        headers.set("Origin", STEAM_COMMUNITY_ORIGIN);
      }
      if (referer) {
        headers.set("Referer", referer);
      }
    }

    const fetchInit: RequestInit = {
      ...rest,
      headers,
      signal: signal ?? AbortSignal.timeout(this.timeoutMs),
    };

    if (this.dispatcher) {
      fetchInit.dispatcher = this.dispatcher;
    }

    return fetch(url, fetchInit);
  }

  private validateRes(res: Response): void {
    if (res.status === 429) {
      this.discardBody(res);
      throw new SteamWebError(ERRORS.RATE_LIMIT);
    }
    if (res.status === 401) {
      this.discardBody(res);
      throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
    }
    if (!res.ok) {
      this.discardBody(res);
      throw new SteamWebError(`Request failed with HTTP status ${res.status}.`);
    }
  }
}
