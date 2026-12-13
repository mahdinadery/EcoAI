import { randomBytes } from "node:crypto";
import { checkAdminAccess, isAdminAccessConfigured } from "@/lib/admin/access";
import { buildLinkedInAuthorizationUrl, LINKEDIN_OAUTH_STATE_COOKIE, LINKEDIN_OAUTH_STATE_TTL_SECONDS, readLinkedInOAuthConfig } from "@/lib/linkedin/oauth";
import { parseLinkedInEncryptionKey } from "@/lib/linkedin/token-crypto";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

/** Starts the admin-authorized LinkedIn OAuth code flow. */
export async function GET(request: Request) {
  if (!isAdminAccessConfigured()) {
    return Response.json(
      { success: false, message: "برای اتصال LinkedIn ابتدا در سرور ADMIN_ACCESS_KEY را تنظیم کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const access = checkAdminAccess(request);
  if (!access.authorized) {
    return Response.json({ success: false, message: access.reason }, { status: 401, headers: NO_STORE_HEADERS });
  }

  let config;
  try {
    config = readLinkedInOAuthConfig();
    parseLinkedInEncryptionKey();
  } catch (error) {
    return Response.json(
      { success: false, message: error instanceof Error ? error.message : "پیکربندی LinkedIn کامل نیست." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const state = randomBytes(32).toString("base64url");
  const secureCookie = new URL(config.redirectUri).protocol === "https:" ? "; Secure" : "";
  const headers = new Headers(NO_STORE_HEADERS);
  headers.set("Location", buildLinkedInAuthorizationUrl(config, state));
  headers.append(
    "Set-Cookie",
    `${LINKEDIN_OAUTH_STATE_COOKIE}=${state}; Path=/api/integrations/linkedin; Max-Age=${LINKEDIN_OAUTH_STATE_TTL_SECONDS}; HttpOnly; SameSite=Lax${secureCookie}`,
  );
  return new Response(null, { status: 302, headers });
}
