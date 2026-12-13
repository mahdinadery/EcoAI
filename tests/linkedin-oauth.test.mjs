import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLinkedInAuthorizationUrl,
  DEFAULT_LINKEDIN_REDIRECT_URI,
  LINKEDIN_OAUTH_CALLBACK_PATH,
  matchesOAuthState,
  readLinkedInOAuthConfig,
  readLinkedInRedirectUri,
} from "../src/lib/linkedin/oauth.ts";
import { decryptLinkedInToken, encryptLinkedInToken, parseLinkedInEncryptionKey } from "../src/lib/linkedin/token-crypto.ts";

const env = (overrides = {}) => ({
  NODE_ENV: "production",
  LINKEDIN_CLIENT_ID: "test-client-id",
  LINKEDIN_CLIENT_SECRET: "test-client-secret",
  LINKEDIN_REDIRECT_URI: `https://ecoai.example.com${LINKEDIN_OAUTH_CALLBACK_PATH}`,
  LINKEDIN_SCOPES: "openid w_organization_social",
  ...overrides,
});

test("LinkedIn OAuth config requires exact callback path, HTTPS, and approved scopes", () => {
  const config = readLinkedInOAuthConfig(env());
  assert.equal(config.redirectUri, `https://ecoai.example.com${LINKEDIN_OAUTH_CALLBACK_PATH}`);
  assert.deepEqual(config.scopes, ["openid", "w_organization_social"]);
  assert.throws(() => readLinkedInOAuthConfig(env({ LINKEDIN_SCOPES: "  " })), /LINKEDIN_SCOPES/);
  assert.throws(() => readLinkedInOAuthConfig(env({ LINKEDIN_REDIRECT_URI: "https://ecoai.example.com/callback" })), /path must be exactly/);
  assert.throws(() => readLinkedInOAuthConfig(env({ LINKEDIN_REDIRECT_URI: `http://ecoai.example.com${LINKEDIN_OAUTH_CALLBACK_PATH}` })), /HTTPS/);
});

test("LinkedIn redirect URI uses the configured production default when omitted", () => {
  const config = readLinkedInOAuthConfig(env({ LINKEDIN_REDIRECT_URI: undefined }));
  assert.equal(config.redirectUri, DEFAULT_LINKEDIN_REDIRECT_URI);
  assert.equal(readLinkedInRedirectUri(env({ LINKEDIN_REDIRECT_URI: undefined })), DEFAULT_LINKEDIN_REDIRECT_URI);
  assert.throws(() => readLinkedInRedirectUri(env({ LINKEDIN_REDIRECT_URI: "https://user:pass@ecoai.example.com/api/integrations/linkedin/callback" })), /credentials/);
});

test("local OAuth callback may use HTTP outside production only", () => {
  const config = readLinkedInOAuthConfig(env({
    NODE_ENV: "development",
    LINKEDIN_REDIRECT_URI: `http://localhost:3000${LINKEDIN_OAUTH_CALLBACK_PATH}`,
  }));
  assert.equal(config.redirectUri, `http://localhost:3000${LINKEDIN_OAUTH_CALLBACK_PATH}`);
  assert.throws(() => readLinkedInOAuthConfig(env({
    NODE_ENV: "production",
    LINKEDIN_REDIRECT_URI: `http://localhost:3000${LINKEDIN_OAUTH_CALLBACK_PATH}`,
  })), /HTTPS/);
});

test("authorization URL uses the configured redirect URI, scopes, and state", () => {
  const config = readLinkedInOAuthConfig(env());
  const url = new URL(buildLinkedInAuthorizationUrl(config, "random-state-value"));
  assert.equal(url.origin, "https://www.linkedin.com");
  assert.equal(url.pathname, "/oauth/v2/authorization");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "test-client-id");
  assert.equal(url.searchParams.get("redirect_uri"), config.redirectUri);
  assert.equal(url.searchParams.get("scope"), "openid w_organization_social");
  assert.equal(url.searchParams.get("state"), "random-state-value");
});

test("OAuth state comparison rejects missing and mismatched values", () => {
  assert.equal(matchesOAuthState("abc", "abc"), true);
  assert.equal(matchesOAuthState("abc", "abd"), false);
  assert.equal(matchesOAuthState("abc", "abcd"), false);
  assert.equal(matchesOAuthState(null, "abc"), false);
});

test("LinkedIn token encryption round-trips and rejects tampering or invalid keys", () => {
  const rawKey = Buffer.alloc(32, 7).toString("base64");
  assert.equal(parseLinkedInEncryptionKey(rawKey).length, 32);
  const encrypted = encryptLinkedInToken("private-access-token", rawKey);
  assert.notEqual(encrypted, "private-access-token");
  assert.equal(decryptLinkedInToken(encrypted, rawKey), "private-access-token");

  const parts = encrypted.split(".");
  parts[3] = `${parts[3].slice(0, -1)}${parts[3].endsWith("A") ? "B" : "A"}`;
  assert.throws(() => decryptLinkedInToken(parts.join("."), rawKey));
  assert.throws(() => parseLinkedInEncryptionKey("not-a-32-byte-key"), /32-byte key/);
});
