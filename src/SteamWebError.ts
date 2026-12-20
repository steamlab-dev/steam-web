export default class SteamWebError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "steam-web";
  }
}
