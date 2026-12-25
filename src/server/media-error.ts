// What failed on the way to a call's media, in this server's own words: fit for
// its log.
export class MediaError extends Error {
  override name = "MediaError";
}
