import { getAttr, hasClass, scanHtml } from "./html.js";
import SteamWebError from "./SteamWebError.js";
import type { FarmableGame, InventoryResponse, Item, Payload } from "./types.js";

export const ERRORS = {
  RATE_LIMIT: "RateLimitExceeded",
  NOT_LOGGEDIN: "NotLoggedIn",
  TOKEN_EXPIRED: "TokenExpired",
  INVALID_TOKEN: "InvalidToken",
  STEAM_ERROR: "SteamCommunityError",
} as const;

const STEAM_ID64_REGEX = /^\d{17}$/;
const MIN_TOKEN_REMAINING_SECONDS = 60;
const ERROR_PAGE_PHRASES = [
  "sorry!",
  "an error was encountered",
  "there was a problem",
  "maintenance",
  "try again later",
];

/**
 * Parses an HTTP `Retry-After` header (either integer seconds or HTTP-date)
 * into a positive integer number of seconds, or `undefined` if invalid/past.
 */
export function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }

  const trimmed = header.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
  }

  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) {
    return undefined;
  }

  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) {
    return undefined;
  }

  return Math.max(1, Math.ceil(diffMs / 1000));
}

export function assertValidSteamId(steamid: string): void {
  if (!STEAM_ID64_REGEX.test(steamid)) {
    throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
  }
}

export function decodeSteamJwt(token: string): {
  payload: Payload;
  tokenType: "access" | "refresh";
} {
  if (typeof token !== "string") {
    throw new SteamWebError(ERRORS.INVALID_TOKEN);
  }

  const parts = token.split(".");
  const encodedPayload = parts[1];
  if (parts.length !== 3 || !encodedPayload) {
    throw new SteamWebError(ERRORS.INVALID_TOKEN);
  }

  let parsed: unknown;
  try {
    const raw = Buffer.from(encodedPayload, "base64url").toString("utf8");
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SteamWebError(ERRORS.INVALID_TOKEN, { cause: error });
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new SteamWebError(ERRORS.INVALID_TOKEN);
  }

  const payload = parsed as Partial<Payload>;
  if (
    typeof payload.sub !== "string" ||
    !STEAM_ID64_REGEX.test(payload.sub) ||
    !Array.isArray(payload.aud) ||
    !payload.aud.every((entry) => typeof entry === "string") ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp)
  ) {
    throw new SteamWebError(ERRORS.INVALID_TOKEN);
  }

  if (!payload.aud.includes("web")) {
    throw new SteamWebError("Token audience is not valid for web.");
  }

  const currTime = Math.floor(Date.now() / 1000);
  if (payload.exp - currTime < MIN_TOKEN_REMAINING_SECONDS) {
    throw new SteamWebError(ERRORS.TOKEN_EXPIRED);
  }

  const tokenType: "access" | "refresh" = payload.aud.includes("renew") ? "refresh" : "access";
  return { payload: payload as Payload, tokenType };
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function parseFirstInt(text: string): number {
  const len = text.length;
  let i = 0;
  while (i < len && !isDigit(text.charCodeAt(i))) {
    i += 1;
  }
  if (i >= len) return 0;

  let value = 0;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (!isDigit(code)) break;
    value = value * 10 + (code - 48);
    i += 1;
  }
  return value;
}

function parseFirstNumber(text: string): number {
  const len = text.length;
  let i = 0;
  while (i < len && !isDigit(text.charCodeAt(i))) {
    i += 1;
  }
  if (i >= len) return 0;

  let numStr = "";
  let seenDot = false;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (isDigit(code)) {
      numStr += text[i];
    } else if (code === 44 /* ',' */) {
      // Skip thousands separators (e.g. "1,234.5").
    } else if (
      code === 46 /* '.' */ &&
      !seenDot &&
      i + 1 < len &&
      isDigit(text.charCodeAt(i + 1))
    ) {
      seenDot = true;
      numStr += ".";
    } else {
      break;
    }
    i += 1;
  }

  return Number(numStr);
}

function parseGameCardAppId(href: string): number {
  const marker = "/gamecards/";
  const idx = href.indexOf(marker);
  if (idx === -1) return 0;

  const start = idx + marker.length;
  let i = start;
  let appId = 0;
  while (i < href.length) {
    const code = href.charCodeAt(i);
    if (!isDigit(code)) break;
    appId = appId * 10 + (code - 48);
    i += 1;
  }
  return i > start ? appId : 0;
}

/**
 * Checks the embedded JWT `exp` claim inside a `steamLoginSecure` cookie value offline.
 * Format: `encodeURIComponent("<steamid64>||<jwt>")`.
 * Throws `TokenExpired` if a valid embedded JWT is expired or within the expiry buffer.
 */
export function assertCookieNotExpired(cookieValue: string): void {
  if (!cookieValue) {
    throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(cookieValue);
  } catch {
    return;
  }

  const sepIdx = decoded.indexOf("||");
  if (sepIdx === -1) return;

  const token = decoded.slice(sepIdx + 2);
  const parts = token.split(".");
  const encodedPayload = parts[1];
  if (parts.length !== 3 || !encodedPayload) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return;
  }

  if (typeof parsed !== "object" || parsed === null) return;
  const exp = (parsed as { exp?: unknown }).exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return;

  const currTime = Math.floor(Date.now() / 1000);
  if (exp - currTime < MIN_TOKEN_REMAINING_SECONDS) {
    throw new SteamWebError(ERRORS.TOKEN_EXPIRED);
  }
}

interface BadgeRowFields {
  seenProgress: boolean;
  progressText: string;
  playtimeText: string;
  titleText: string;
  droppedCards: number;
}

function createBadgeFieldTracker(html: string) {
  let loggedOut = false;
  let steamErrorPage = html.trim().length === 0;
  let seenFirstActionLink = false;
  let firstActionLinkDepth = -1;
  let firstActionLinkText = "";
  let messageDepth = -1;
  let messageText = "";

  let seenProgress = false;
  let seenPlaytime = false;
  let seenTitle = false;

  let progressDepth = -1;
  let progressText = "";
  let playtimeDepth = -1;
  let playtimeText = "";
  let titleDepth = -1;
  let titleText = "";
  let excludeTitleDepth = -1;
  let headerDepth = -1;
  let headerText = "";
  let droppedCards = 0;

  return {
    checkPageState(
      attrsStart: number,
      attrsEnd: number,
      classStart: number,
      classEnd: number,
      depth: number,
      isVoid: boolean,
    ): void {
      if (
        classStart !== -1 &&
        (hasClass(html, classStart, classEnd, "error_ctn") ||
          hasClass(html, classStart, classEnd, "profile_fatalerror"))
      ) {
        steamErrorPage = true;
      }

      if (
        messageDepth === -1 &&
        !isVoid &&
        getAttr(html, attrsStart, attrsEnd, "id") === "message"
      ) {
        messageDepth = depth;
        messageText = "";
      }
    },

    checkActionLink(
      tag: string,
      attrsStart: number,
      attrsEnd: number,
      classStart: number,
      classEnd: number,
      depth: number,
      isVoid: boolean,
    ): false | undefined {
      if (!hasClass(html, classStart, classEnd, "global_action_link")) {
        return undefined;
      }
      if (!seenFirstActionLink) {
        seenFirstActionLink = true;
        if (!isVoid) {
          firstActionLinkDepth = depth;
        }
      }
      if (tag === "a") {
        const href = getAttr(html, attrsStart, attrsEnd, "href");
        if (href?.includes("/login")) {
          loggedOut = true;
          return false;
        }
      }
      return undefined;
    },

    onFieldOpen(classStart: number, classEnd: number, depth: number, isVoid: boolean): void {
      if (titleDepth !== -1 && excludeTitleDepth === -1) {
        if (hasClass(html, classStart, classEnd, "badge_view_details") && !isVoid) {
          excludeTitleDepth = depth;
        }
      }
      if (!seenProgress && hasClass(html, classStart, classEnd, "progress_info_bold")) {
        seenProgress = true;
        if (!isVoid) {
          progressDepth = depth;
          progressText = "";
        }
      }
      if (!seenPlaytime && hasClass(html, classStart, classEnd, "badge_title_stats_playtime")) {
        seenPlaytime = true;
        if (!isVoid) {
          playtimeDepth = depth;
          playtimeText = "";
        }
      }
      if (!seenTitle && hasClass(html, classStart, classEnd, "badge_title")) {
        seenTitle = true;
        if (!isVoid) {
          titleDepth = depth;
          titleText = "";
        }
      }
      if (headerDepth === -1 && hasClass(html, classStart, classEnd, "card_drop_info_header")) {
        if (!isVoid) {
          headerDepth = depth;
          headerText = "";
        }
      }
    },

    wantText: (): boolean =>
      firstActionLinkDepth !== -1 ||
      messageDepth !== -1 ||
      progressDepth !== -1 ||
      playtimeDepth !== -1 ||
      (titleDepth !== -1 && excludeTitleDepth === -1) ||
      headerDepth !== -1,

    onText(text: string): void {
      if (firstActionLinkDepth !== -1) firstActionLinkText += text;
      if (messageDepth !== -1) messageText += text;
      if (progressDepth !== -1) progressText += text;
      if (playtimeDepth !== -1) playtimeText += text;
      if (titleDepth !== -1 && excludeTitleDepth === -1) titleText += text;
      if (headerDepth !== -1) headerText += text;
    },

    onClose(depth: number): false | undefined {
      if (depth === firstActionLinkDepth) {
        firstActionLinkDepth = -1;
        if (firstActionLinkText.toLowerCase().includes("login")) {
          loggedOut = true;
          return false;
        }
      }
      if (depth === messageDepth) {
        messageDepth = -1;
        const lower = messageText.toLowerCase();
        if (ERROR_PAGE_PHRASES.some((phrase) => lower.includes(phrase))) {
          steamErrorPage = true;
        }
      }
      if (depth === excludeTitleDepth) excludeTitleDepth = -1;
      if (depth === titleDepth) titleDepth = -1;
      if (depth === playtimeDepth) playtimeDepth = -1;
      if (depth === progressDepth) progressDepth = -1;
      if (depth === headerDepth) {
        headerDepth = -1;
        if (headerText.includes("Card drops received")) {
          droppedCards = parseFirstNumber(headerText);
        }
      }
      return undefined;
    },

    resetRow(): void {
      seenProgress = false;
      seenPlaytime = false;
      seenTitle = false;
      progressDepth = -1;
      progressText = "";
      playtimeDepth = -1;
      playtimeText = "";
      titleDepth = -1;
      titleText = "";
      excludeTitleDepth = -1;
      headerDepth = -1;
      headerText = "";
      droppedCards = 0;
    },

    snapshot(): BadgeRowFields {
      return { seenProgress, progressText, playtimeText, titleText, droppedCards };
    },

    assertLoggedIn(): void {
      if (
        loggedOut ||
        (firstActionLinkDepth !== -1 && firstActionLinkText.toLowerCase().includes("login"))
      ) {
        throw new SteamWebError(ERRORS.NOT_LOGGEDIN);
      }
    },

    assertValidSteamPage(): void {
      if (messageDepth !== -1) {
        const lower = messageText.toLowerCase();
        if (ERROR_PAGE_PHRASES.some((phrase) => lower.includes(phrase))) {
          steamErrorPage = true;
        }
      }
      if (steamErrorPage) {
        throw new SteamWebError(ERRORS.STEAM_ERROR);
      }
    },
  };
}

function toFarmableGame(appId: number, fields: BadgeRowFields): FarmableGame {
  const remainingCards = parseFirstInt(fields.progressText);
  const playTime = fields.playtimeText.includes("hrs on record")
    ? parseFirstNumber(fields.playtimeText)
    : 0;
  const name = fields.titleText.replaceAll("\u00A0", " ").trim();
  return { name, appId, playTime, remainingCards, droppedCards: fields.droppedCards };
}

export function parseBadgesPage(
  html: string,
  out: FarmableGame[] = [],
): { games: FarmableGame[]; totalPages: number; sawNonFarmableGameBadge: boolean } {
  const tracker = createBadgeFieldTracker(html);

  let totalPages = 1;
  let pageLinkDepth = -1;
  let pageLinkText = "";
  let sawNonFarmableGameBadge = false;

  let badgeDepth = -1;
  let appId = 0;
  let seenOverlay = false;

  const finishBadgeRow = (): void => {
    const fields = tracker.snapshot();
    if (appId > 0) {
      if (fields.seenProgress && fields.progressText.toLowerCase().includes("card")) {
        const game = toFarmableGame(appId, fields);
        if (game.remainingCards > 0) {
          out.push(game);
        } else {
          sawNonFarmableGameBadge = true;
        }
      } else {
        sawNonFarmableGameBadge = true;
      }
    }

    badgeDepth = -1;
    appId = 0;
    seenOverlay = false;
    tracker.resetRow();
  };

  scanHtml(html, {
    onOpen(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) {
      tracker.checkPageState(attrsStart, attrsEnd, classStart, classEnd, depth, isVoid);
      if (classStart === -1) return undefined;

      if (
        tracker.checkActionLink(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) ===
        false
      ) {
        return false;
      }

      if (pageLinkDepth === -1 && hasClass(html, classStart, classEnd, "pagelink")) {
        if (!isVoid) {
          pageLinkDepth = depth;
          pageLinkText = "";
        }
      }

      if (badgeDepth === -1) {
        if (hasClass(html, classStart, classEnd, "badge_row") && !isVoid) {
          badgeDepth = depth;
        }
        return undefined;
      }

      if (!seenOverlay && hasClass(html, classStart, classEnd, "badge_row_overlay")) {
        seenOverlay = true;
        const href = getAttr(html, attrsStart, attrsEnd, "href");
        if (href) {
          appId = parseGameCardAppId(href);
        }
      }

      tracker.onFieldOpen(classStart, classEnd, depth, isVoid);
      return undefined;
    },

    wantText: () => pageLinkDepth !== -1 || tracker.wantText(),

    onText(text) {
      if (pageLinkDepth !== -1) pageLinkText += text;
      tracker.onText(text);
      return undefined;
    },

    onClose(_tag, depth) {
      if (depth === pageLinkDepth) {
        pageLinkDepth = -1;
        const pageNum = parseFirstInt(pageLinkText);
        if (pageNum > totalPages) {
          totalPages = pageNum;
        }
      }
      if (tracker.onClose(depth) === false) {
        return false;
      }
      if (depth === badgeDepth) {
        finishBadgeRow();
      }
      return undefined;
    },
  });

  tracker.assertLoggedIn();
  tracker.assertValidSteamPage();
  return { games: out, totalPages, sawNonFarmableGameBadge };
}

export function parseGameCardPage(html: string, appId: number): FarmableGame | null {
  const tracker = createBadgeFieldTracker(html);

  scanHtml(html, {
    onOpen(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) {
      tracker.checkPageState(attrsStart, attrsEnd, classStart, classEnd, depth, isVoid);
      if (classStart === -1) return undefined;

      if (
        tracker.checkActionLink(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) ===
        false
      ) {
        return false;
      }

      tracker.onFieldOpen(classStart, classEnd, depth, isVoid);
      return undefined;
    },

    wantText: () => tracker.wantText(),

    onText(text) {
      tracker.onText(text);
      return undefined;
    },

    onClose(_tag, depth) {
      return tracker.onClose(depth);
    },
  });

  tracker.assertLoggedIn();
  tracker.assertValidSteamPage();

  const fields = tracker.snapshot();
  if (!fields.seenProgress || !fields.progressText.toLowerCase().includes("card")) {
    return null;
  }

  return toFarmableGame(appId, fields);
}

export function parseAvatarFrame(html: string): string | null {
  let frameDepth = -1;
  let frameSrc: string | null = null;

  scanHtml(html, {
    onOpen(tag, attrsStart, attrsEnd, classStart, classEnd, depth, isVoid) {
      if (frameDepth === -1) {
        if (classStart !== -1 && hasClass(html, classStart, classEnd, "profile_avatar_frame")) {
          if (isVoid) {
            return false;
          }
          frameDepth = depth;
        }
        return undefined;
      }

      if (tag === "img") {
        frameSrc = getAttr(html, attrsStart, attrsEnd, "src");
        return false;
      }
      return undefined;
    },
    onClose(_tag, depth) {
      if (depth === frameDepth) {
        return false;
      }
      return undefined;
    },
  });

  return frameSrc;
}

export function parseInventoryItems(data: InventoryResponse, contextId: string): Item[] {
  const inventory = data.rgInventory;
  const descriptions = data.rgDescriptions;
  if (!inventory || !descriptions) {
    return [];
  }

  const items: Item[] = [];
  for (const key in inventory) {
    const asset = inventory[key];
    if (!asset) continue;

    const description = descriptions[`${asset.classid}_${asset.instanceid}`];
    if (!description) continue;

    items.push({
      assetid: asset.id,
      amount: asset.amount,
      icon: description.icon_url,
      name: description.name,
      type: description.type,
      tradable: description.tradable === 1,
      contextId,
    });
  }

  return items;
}

export function parseJsonSafely<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
