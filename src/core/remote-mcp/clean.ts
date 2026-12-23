// Takes what signs in to a service out of what it says, should it say it back.
export const cleaner = (secret: {
  url: string;
  token?: string;
}): ((text: string) => string) => {
  const { token = "", url } = secret;
  const { origin } = new URL(url);
  // An address longer than its origin may carry a secret of its own.
  const hidden = [url, token].filter(
    (s) => s !== "" && s !== origin && s !== `${origin}/`
  );
  return (text) => {
    let safe = text;
    for (const secretText of hidden) {
      safe = safe.replaceAll(secretText, "[removed]");
    }
    return safe;
  };
};
