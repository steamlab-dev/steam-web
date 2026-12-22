export interface SteamWebErrorOptions extends ErrorOptions {
  statusCode?: number;
  retryAfterSeconds?: number;
}

export default class SteamWebError extends Error {
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options?: SteamWebErrorOptions) {
    super(message, options);
    this.name = "steam-web";
    if (options?.statusCode !== undefined) {
      this.statusCode = options.statusCode;
    }
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}
