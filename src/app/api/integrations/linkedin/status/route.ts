import { checkAdminAccess, isAdminAccessConfigured } from "@/lib/admin/access";
import { readLinkedInRedirectUri } from "@/lib/linkedin/oauth";
import { parseLinkedInEncryptionKey } from "@/lib/linkedin/token-crypto";
import { readLinkedInConnectionStatus } from "@/lib/linkedin/token-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  if (!isAdminAccessConfigured()) {
    return Response.json(
      { success: false, message: "برای مشاهدهٔ وضعیت LinkedIn ابتدا ADMIN_ACCESS_KEY را در سرور تنظیم کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const access = checkAdminAccess(request);
  if (!access.authorized) {
    return Response.json({ success: false, message: access.reason }, { status: 401, headers: NO_STORE_HEADERS });
  }

  try {
    const status = await readLinkedInConnectionStatus();
    let redirectUri: string | null = null;
    try {
      redirectUri = readLinkedInRedirectUri();
    } catch {
      // Do not echo an invalid server value (it could contain credentials).
    }
    const scopes = process.env.LINKEDIN_SCOPES?.trim().split(/\s+/).filter(Boolean) ?? [];
    const scopesConfigured = scopes.length > 0 && scopes.every((scope) => /^[A-Za-z0-9._:-]+$/.test(scope));
    let encryptionKeyConfigured = false;
    try {
      parseLinkedInEncryptionKey();
      encryptionKeyConfigured = true;
    } catch {
      // Report readiness only; never include key material in this response.
    }
    return Response.json(
      {
        success: true,
        ...status,
        redirectUri,
        configuration: {
          clientIdConfigured: Boolean(process.env.LINKEDIN_CLIENT_ID?.trim()),
          clientSecretConfigured: Boolean(process.env.LINKEDIN_CLIENT_SECRET?.trim()),
          redirectUriConfigured: Boolean(redirectUri),
          scopesConfigured,
          organizationPublishingScopeConfigured: scopes.includes("w_organization_social"),
          scopes,
          encryptionKeyConfigured,
          adminAccessConfigured: isAdminAccessConfigured(),
        },
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return Response.json(
      { success: false, message: "وضعیت LinkedIn خوانده نشد؛ اجرای db:ensure و تنظیم کلید رمزگذاری را بررسی کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
