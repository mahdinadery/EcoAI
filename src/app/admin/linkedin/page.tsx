import { AdminGateScreen } from "@/components/admin/admin-gate-screen";
import { AdminKeyQuerySync } from "@/components/admin/admin-key-query-sync";
import { LinkedInIntegrationConsole } from "@/components/admin/linkedin-integration-console";
import { Sidebar } from "@/components/sidebar";
import { adminKeyForClient, getAdminPageAccess } from "@/lib/admin/page-access";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export const metadata = {
  title: "اتصال صفحهٔ شرکت LinkedIn | EcoAI",
  description: "آماده‌سازی اتصال امن فید صفحهٔ شرکت LinkedIn",
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LinkedInAdminPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const access = await getAdminPageAccess(params.key);

  if (!access.authorized) {
    return <AdminGateScreen />;
  }

  const clientKey = adminKeyForClient(access);

  return (
    <div className="min-h-screen bg-canvas-2 text-ink" dir="rtl">
      <div className="lg:flex">
        <Sidebar />
        <main className="min-w-0 flex-1">
          <div className="mx-auto max-w-[1480px] p-4 sm:p-6 lg:p-10">
            {!access.gateConfigured ? (
              <div className="mb-6 rounded-2xl border border-warn-line bg-warn-soft px-5 py-4 text-sm text-warn-ink">
                <p className="font-bold">این صفحه باید فقط در محیط امن مدیریت در دسترس باشد.</p>
                <p className="mt-1 leading-6">متغیر <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-xs">ADMIN_ACCESS_KEY</code> را در سرور تنظیم کن تا API تنظیمات LinkedIn قفل بماند.</p>
              </div>
            ) : null}
            <AdminKeyQuerySync adminKey={clientKey} />
            <LinkedInIntegrationConsole adminKey={clientKey} />
          </div>
        </main>
      </div>
    </div>
  );
}
