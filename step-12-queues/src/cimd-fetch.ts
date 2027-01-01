/**
 * The CIMD transport for Cloudflare Workers.
 *
 * `cimd()` fetches a client's Client ID Metadata Document (an HTTPS URL the
 * client chose) to learn who is asking to connect. The bundled
 * `@better-auth/cimd/node` transport is Node-only: it resolves the hostname,
 * rejects special-use addresses and pins the approved address. Workers has no
 * DNS resolution and cannot pin an address, so this transport enforces what it
 * can: HTTPS only, no credentials in the URL, no private or link-local hosts,
 * and no redirects (a redirect would let an approved host bounce the fetch to
 * one that was never checked).
 *
 * The remaining gap is documented rather than hidden: a public hostname that
 * resolves to a private address is not detectable from inside Workers. That is
 * acceptable here because the only caller of this fetch is Better Auth's client
 * resolution, and the response is treated as claims the client makes about
 * itself, never as proof of identity.
 */

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^0\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
  /\.local$/i,
];

function isPrivateHost(hostname: string): boolean {
  if (PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(hostname))) return true;

  // 172.16.0.0/12 is private; 172.15 and 172.32 are not.
  const match = /^172\.(\d{1,3})\./.exec(hostname);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }

  return false;
}

function toUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  if (typeof input === "string") return new URL(input);
  return new URL(input.url);
}

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = toUrl(input);

  if (url.protocol !== "https:") {
    throw new Error("A client metadata document must be served over HTTPS.");
  }
  if (url.username || url.password) {
    throw new Error("A client metadata document URL must not carry credentials.");
  }
  if (isPrivateHost(url.hostname)) {
    throw new Error("A client metadata document must not be fetched from a private address.");
  }

  return fetch(url, {
    ...init,
    // `manual` makes a redirect a response we can refuse instead of follow.
    redirect: "manual",
  });
}
