export type FetchDispatcher = NonNullable<RequestInit["dispatcher"]>;

export interface ProxyConfiguration {
  host: string;
  port: number;
  protocol: "http" | "https" | "socks5";
  username?: string;
  password?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface Options {
  proxy?: ProxyConfiguration;
  dispatcher?: FetchDispatcher;
  timeoutMs?: number;
  pageDelayMs?: number;
}

export interface FetchOptions extends RequestInit {
  headers: Headers;
}

export interface Session {
  cookies: string;
  sessionid: string;
  steamid: string;
}

export interface FarmableGame {
  name: string;
  appId: number;
  playTime: number;
  remainingCards: number;
  droppedCards: number;
}

export interface Item {
  assetid: string;
  amount: string;
  icon: string;
  name: string;
  type: string;
  tradable: boolean;
  contextId: string;
}

export type ProfilePrivacy = "public" | "friendsOnly" | "private";

export interface PrivacySettings {
  profile: ProfilePrivacy;
  inventory: ProfilePrivacy;
  gifts: ProfilePrivacy;
  ownedGames: ProfilePrivacy;
  playtime: ProfilePrivacy;
  friendsList: ProfilePrivacy;
  commentPermission?: ProfilePrivacy;
}

export type AvatarImage = Buffer | Uint8Array;

export interface AvatarUploadResponse {
  success: boolean;
  images: { "0": string; full: string; medium: string };
  hash: string;
  message: string;
}

export interface InventoryAsset {
  id: string;
  classid: string;
  instanceid: string;
  amount: string;
}

export interface InventoryDescription {
  classid: string;
  instanceid: string;
  icon_url: string;
  name: string;
  type: string;
  tradable: number;
}

export interface InventoryResponse {
  success: boolean;
  Error?: string;
  rgInventory?: Record<string, InventoryAsset>;
  rgDescriptions?: Record<string, InventoryDescription>;
}

export interface AjaxResponse {
  success: boolean | number;
  [key: string]: unknown;
}

export interface FinalizeloginRes {
  steamID: string;
  redir: string;
  transfer_info: { url: string; params: { nonce: string; auth: string } }[];
  primary_domain: string;
  success?: boolean;
  error?: number;
}

export interface Payload {
  iss: string;
  sub: string;
  aud: string[];
  exp: number;
  nbf: number;
  iat: number;
  jti: string;
  oat: number;
  per: number;
  ip_subject: string;
  ip_confirmer: string;
}

export interface Notifications {
  notifications: {
    "1": number;
    "2": number;
    "3": number;
    "4": number;
    "5": number;
    "6": number;
    "8": number;
    "9": number;
    "10": number;
    "11": number;
  };
}
