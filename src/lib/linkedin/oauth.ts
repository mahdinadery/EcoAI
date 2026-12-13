import { timingSafeEqual } from "node:crypto";

export const LINKEDIN_AUTHORIZATION_ENDPOINT = "https://www.linkedin.com/oauth/v2/authorization";
export const LINKEDIN_TOKEN_ENDPOINT = "https://www.linkedin.com/oauth/v2/accessToken";
export const LINKEDIN_OAUTH_CALLBACK_PATH = "/api/integrations/linkedin/callback";
export const DEFAULT_LINKEDIN_REDIRECT_URI = `https://ecoai-d22f.onrender.com${LINKEDIN_OAUTH_CALLBACK_PATH}`;
export const LINKEDIN_OAUTH_STATE_COOKIE = "linkedin_oauth_state";
export const LINKEDIN_OAUTH_STATE_TTL_SECONDS = 10 * 60;

export type LinkedInOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string[];
};

function value(env: Record<string, string | undefined>, key: string): string {
  return env[key]?.trim() ?? "";
}

function parseRedirectUri(raw: string, isProduction: boolean): string {
  let uri: URL;
  try {
    uri = new URL(raw);
  } catch {
    throw new Error("LINKEDIN_REDIRECT_URI must be a valid absolute URL.");
  }

  const localHttp = !isProduction && uri.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(uri.hostname);
  if (uri.protocol !== "https:" && !localHttp) {
    throw new Error("LINKEDIN_REDIRECT_URI must use HTTPS (HTTP is allowed only for local development).");
  }
  if (uri.username || uri.password || uri.search || uri.hash) {
    throw new Error("LINKEDIN_REDIRECT_URI must not contain credentials, a query string, or a fragment.");
  }
  if (uri.pathname !== LINKEDIN_OAUTH_CALLBACK_PATH) {
    throw new Error(`LINKEDIN_REDIRECT_URI path must be exactly ${LINKEDIN_OAUTH_CALLBACK_PATH}.`);
  }

  return uri.toString();
}

export function readLinkedInRedirectUri(
  env: Record<string, string | undefined> = process.env,
): string {
  const rawRedirectUri = value(env, "LINKEDIN_REDIRECT_URI") || DEFAULT_LINKEDIN_REDIRECT_URI;
  return parseRedirectUri(rawRedirectUri, value(env, "NODE_ENV") === "production");
}

export function readLinkedInOAuthConfig(
  env: Record<string, string | undefined> = process.env,
): LinkedInOAuthConfig {
  const clientId = value(env, "LINKEDIN_CLIENT_ID");
  const clientSecret = value(env, "LINKEDIN_CLIENT_SECRET");
  const scopes = value(env, "LINKEDIN_SCOPES").split(/\s+/).filter(Boolean);
  const missing = [
    !clientId ? "LINKEDIN_CLIENT_ID" : "",
    !clientSecret ? "LINKEDIN_CLIENT_SECRET" : "",
    scopes.length === 0 ? "LINKEDIN_SCOPES" : "",
  ].filter(Boolean);

  if (missing.length > 0) {
    throw new Error(`Configure these server environment variables first: ${missing.join(", " )}.`);
  }
  if (scopes.some((scope) => !/^[A-Za-z0-9._:-]+$/.test(scope))) {
    throw new Error("LINKEDIN_SCOPES contains an invalid scope name.");
  }

  return {
    clientId,
    clientSecret,
    redirectUri: readLinkedInRedirectUri(env),
    scopes,
  };
}

export function buildLinkedInAuthorizationUrl(config: LinkedInOAuthConfig, state: string): string {
  const url = new URL(LINKEDIN_AUTHORIZATION_ENDPOINT);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scopes.join(" "),
    state,
  }).toString();
  return url.toString();
}

export function matchesOAuthState(expected: string | null | undefined, received: string | null | undefined): boolean {
  if (!expected || !received) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const receivedBytes = Buffer.from(received, "utf8");
  return expectedBytes.length === receivedBytes.length && timingSafeEqual(expectedBytes, receivedBytes);
}
