import { checkAdminAccess, isAdminAccessConfigured } from "@/lib/admin/access";
import { parseLinkedInCompanyPageInput, type LinkedInCompanyPageInput } from "@/lib/linkedin/company-page-input";
import { readLinkedInCompanyPageSettings, saveLinkedInCompanyPageSettings } from "@/lib/linkedin/company-settings";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

function authorize(request: Request): Response | null {
  if (!isAdminAccessConfigured()) {
    return Response.json(
      { success: false, message: "برای تنظیم صفحهٔ LinkedIn ابتدا ADMIN_ACCESS_KEY را در سرور تنظیم کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
  const access = checkAdminAccess(request);
  if (!access.authorized) {
    return Response.json({ success: false, message: access.reason }, { status: 401, headers: NO_STORE_HEADERS });
  }
  return null;
}

export async function GET(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;
  try {
    const settings = await readLinkedInCompanyPageSettings();
    return Response.json({ success: true, ...settings }, { headers: NO_STORE_HEADERS });
  } catch {
    return Response.json(
      { success: false, message: "تنظیم صفحهٔ شرکت خوانده نشد؛ اجرای db:ensure را بررسی کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}

export async function PUT(request: Request) {
  const denied = authorize(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ success: false, message: "بدنهٔ JSON معتبر نیست." }, { status: 400, headers: NO_STORE_HEADERS });
  }

  let input: LinkedInCompanyPageInput;
  try {
    input = parseLinkedInCompanyPageInput(body && typeof body === "object" ? body as Record<string, unknown> : {});
  } catch (error) {
    return Response.json(
      { success: false, message: error instanceof Error ? error.message : "ورودی صفحهٔ شرکت معتبر نیست." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  try {
    await saveLinkedInCompanyPageSettings(input);
    return Response.json({ success: true, ...input }, { headers: NO_STORE_HEADERS });
  } catch {
    return Response.json(
      { success: false, message: "ذخیرهٔ تنظیمات انجام نشد؛ اجرای db:ensure و اتصال پایگاه داده را بررسی کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
