/**
 * The address the options page's "Open server" link goes to: the server's own pages, as typed in Server address. Only
 * a web address; anything else (half typed, another scheme) gives no link rather than one that goes nowhere.
 */
export function serverHomeUrl(raw: string): string | null {
  const typed = raw.trim();
  if (!typed) return null;
  let url: URL;
  try {
    url = new URL(typed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // Credentials in an address would be handed to the browser's address bar; a server of this kind never needs them
  if (url.username || url.password) return null;
  return url.href;
}
