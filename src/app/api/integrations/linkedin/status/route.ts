import { checkAdminAccess, isAdminAccessConfigured } from "@/lib/admin/access";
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
    return Response.json({ success: true, ...status }, { headers: NO_STORE_HEADERS });
  } catch {
    return Response.json(
      { success: false, message: "وضعیت LinkedIn خوانده نشد؛ اجرای db:ensure و تنظیم کلید رمزگذاری را بررسی کنید." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
