import { readCookieValue, isAdminAccessConfigured } from "@/lib/admin/access";
import { LINKEDIN_OAUTH_STATE_COOKIE, LINKEDIN_TOKEN_ENDPOINT, matchesOAuthState, readLinkedInOAuthConfig } from "@/lib/linkedin/oauth";
import { parseLinkedInEncryptionKey } from "@/lib/linkedin/token-crypto";
import { saveLinkedInTokenSet } from "@/lib/linkedin/token-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

function secureRequest(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  return new URL(request.url).protocol === "https:";
}

function clearStateCookie(request: Request): string {
  const secure = secureRequest(request) ? "; Secure" : "";
  return `${LINKEDIN_OAUTH_STATE_COOKIE}=; Path=/api/integrations/linkedin; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
}

function json(request: Request, payload: Record<string, unknown>, status = 200): Response {
  const headers = new Headers(NO_STORE_HEADERS);
  headers.append("Set-Cookie", clearStateCookie(request));
  return Response.json(payload, { status, headers });
}

/** LinkedIn OAuth callback. OAuth state is one-time, short-lived, and browser-bound. */
export async function GET(request: Request) {
  if (!isAdminAccessConfigured()) {
    return json(request, { success: false, message: "اتصال LinkedIn غیرفعال است؛ ADMIN_ACCESS_KEY تنظیم نشده است." }, 503);
  }

  const url = new URL(request.url);
  const stateCookie = readCookieValue(request.headers.get("cookie"), LINKEDIN_OAUTH_STATE_COOKIE);
  const state = url.searchParams.get("state");
  if (!matchesOAuthState(stateCookie, state)) {
    return json(request, { success: false, message: "درخواست OAuth معتبر یا منقضی‌شده نیست؛ دوباره اتصال را شروع کنید." }, 400);
  }

  const providerError = url.searchParams.get("error");
  if (providerError) {
    return json(request, { success: false, message: "LinkedIn اتصال را تأیید نکرد؛ مجوزهای اپ را بررسی و دوباره تلاش کنید." }, 400);
  }

  const code = url.searchParams.get("code");
  if (!code || code.length > 4096) {
    return json(request, { success: false, message: "کد بازگشتی از LinkedIn معتبر نیست." }, 400);
  }

  let config;
  try {
    config = readLinkedInOAuthConfig();
    parseLinkedInEncryptionKey();
  } catch (error) {
    return json(
      request,
      { success: false, message: error instanceof Error ? error.message : "پیکربندی LinkedIn کامل نیست." },
      503,
    );
  }

  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });
    const response = await fetch(LINKEDIN_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const payload: unknown = await response.json().catch(() => null);
    const tokenPayload = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    const accessToken = typeof tokenPayload?.access_token === "string" ? tokenPayload.access_token : "";
    const expiresIn = Number(tokenPayload?.expires_in);
    const refreshToken = typeof tokenPayload?.refresh_token === "string" ? tokenPayload.refresh_token : null;

    if (!response.ok || !accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      return json(
        request,
        { success: false, message: "دریافت توکن از LinkedIn ناموفق بود؛ Client ID، مجوزها و Redirect URI را بررسی کنید." },
        502,
      );
    }

    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    await saveLinkedInTokenSet({
      accessToken,
      refreshToken,
      expiresAt,
      scopes: config.scopes,
    });

    return json(request, {
      success: true,
      connected: true,
      expiresAt: expiresAt.toISOString(),
      requestedScopes: config.scopes,
      message: "اتصال OAuth لینکدین برقرار شد؛ هیچ توکنی در پاسخ نمایش داده نمی‌شود.",
    });
  } catch {
    return json(request, { success: false, message: "تکمیل امن اتصال LinkedIn ناموفق بود؛ تنظیمات سرور را بررسی کنید." }, 502);
  }
}
