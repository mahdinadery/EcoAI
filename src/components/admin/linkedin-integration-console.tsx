"use client";

import { useCallback, useEffect, useState } from "react";

type ConfigurationStatus = {
  clientIdConfigured: boolean;
  clientSecretConfigured: boolean;
  redirectUriConfigured: boolean;
  scopesConfigured: boolean;
  organizationPublishingScopeConfigured: boolean;
  scopes: string[];
  encryptionKeyConfigured: boolean;
  adminAccessConfigured: boolean;
};

type LinkedInStatus = {
  success: boolean;
  connected?: boolean;
  expiresAt?: string | null;
  requestedScopes?: string[];
  redirectUri?: string | null;
  configuration?: ConfigurationStatus;
  message?: string;
};

type CompanyPageSettings = {
  success: boolean;
  companyPageUrl?: string | null;
  organizationUrn?: string | null;
  message?: string;
};

function authHeaders(adminKey: string): Record<string, string> {
  return adminKey ? { "x-admin-key": adminKey } : {};
}

function formatExpiry(iso?: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString("fa-IR", { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return iso;
  }
}

function Requirement({ label, ok }: { label: string; ok: boolean }) {
  return (
    <li className="flex items-center gap-2 text-xs">
      <span className={ok ? "text-ok-ink" : "text-warn-ink"}>{ok ? "✓" : "!"}</span>
      <span className={ok ? "text-ink-soft" : "text-warn-ink"}>{label}</span>
    </li>
  );
}

export function LinkedInIntegrationConsole({ adminKey = "" }: { adminKey?: string }) {
  const [status, setStatus] = useState<LinkedInStatus | null>(null);
  const [pageUrl, setPageUrl] = useState("");
  const [organizationUrn, setOrganizationUrn] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const fetchSettings = useCallback(async () => {
    const headers = authHeaders(adminKey);
    const [statusResponse, pageResponse] = await Promise.all([
      fetch("/api/integrations/linkedin/status", { headers, cache: "no-store" }),
      fetch("/api/integrations/linkedin/company-page", { headers, cache: "no-store" }),
    ]);
    const statusPayload = await statusResponse.json().catch(() => null) as LinkedInStatus | null;
    const pagePayload = await pageResponse.json().catch(() => null) as CompanyPageSettings | null;
    if (!statusResponse.ok || !statusPayload?.success) {
      throw new Error(statusPayload?.message ?? "وضعیت اتصال LinkedIn دریافت نشد.");
    }
    if (!pageResponse.ok || !pagePayload?.success) {
      throw new Error(pagePayload?.message ?? "تنظیم صفحهٔ شرکت دریافت نشد.");
    }
    return { statusPayload, pagePayload };
  }, [adminKey]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const { statusPayload, pagePayload } = await fetchSettings();
      setStatus(statusPayload);
      setPageUrl(pagePayload.companyPageUrl ?? "");
      setOrganizationUrn(pagePayload.organizationUrn ?? "");
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "بارگذاری تنظیمات LinkedIn ناموفق بود.");
    } finally {
      setLoading(false);
    }
  }, [fetchSettings]);

  useEffect(() => {
    let active = true;
    fetchSettings()
      .then(({ statusPayload, pagePayload }) => {
        if (!active) return;
        setStatus(statusPayload);
        setPageUrl(pagePayload.companyPageUrl ?? "");
        setOrganizationUrn(pagePayload.organizationUrn ?? "");
      })
      .catch((loadError: unknown) => {
        if (active) setError(loadError instanceof Error ? loadError.message : "بارگذاری تنظیمات LinkedIn ناموفق بود.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchSettings]);

  async function saveCompanyPage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/integrations/linkedin/company-page", {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...authHeaders(adminKey) },
        body: JSON.stringify({ companyPageUrl: pageUrl, organizationUrn }),
      });
      const payload = await response.json().catch(() => null) as CompanyPageSettings | null;
      if (!response.ok || !payload?.success) {
        throw new Error(payload?.message ?? "ذخیرهٔ صفحهٔ شرکت ناموفق بود.");
      }
      setPageUrl(payload.companyPageUrl ?? "");
      setOrganizationUrn(payload.organizationUrn ?? "");
      setNotice("لینک صفحهٔ شرکت ذخیره شد.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "ذخیرهٔ صفحهٔ شرکت ناموفق بود.");
    } finally {
      setSaving(false);
    }
  }

  async function copyRedirectUri() {
    if (!status?.redirectUri) return;
    try {
      await navigator.clipboard.writeText(status.redirectUri);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("کپی خودکار ممکن نشد؛ آدرس را دستی انتخاب و کپی کنید.");
    }
  }

  async function startOAuthConnection() {
    setConnecting(true);
    setError("");
    try {
      // A query-key login must be exchanged for the existing HttpOnly session
      // cookie before browser navigation (a redirect cannot carry x-admin-key).
      if (adminKey) {
        const response = await fetch("/api/admin/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ key: adminKey }),
          cache: "no-store",
        });
        const payload = await response.json().catch(() => null) as { success?: boolean; message?: string } | null;
        if (!response.ok || !payload?.success) {
          throw new Error(payload?.message ?? "نشست مدیریتی تأیید نشد؛ دوباره وارد شو.");
        }
      }
      window.location.assign("/api/integrations/linkedin/connect");
    } catch (connectError) {
      setError(connectError instanceof Error ? connectError.message : "شروع اتصال LinkedIn ناموفق بود.");
      setConnecting(false);
    }
  }

  const configuration = status?.configuration;
  const readyToConnect = Boolean(
    configuration?.clientIdConfigured &&
    configuration.clientSecretConfigured &&
    configuration.redirectUriConfigured &&
    configuration.scopesConfigured &&
    configuration.organizationPublishingScopeConfigured &&
    configuration.encryptionKeyConfigured &&
    configuration.adminAccessConfigured,
  );

  return (
    <section className="space-y-5">
      <header>
        <p className="text-xs font-bold uppercase tracking-wide text-accent">یکپارچه‌سازی</p>
        <h1 className="mt-1 text-2xl font-bold text-ink">اتصال صفحهٔ شرکت LinkedIn</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-muted">
          لینک صفحه و تنظیمات OAuth را اینجا آماده کن. این مرحله فقط اتصال را مدیریت می‌کند؛ انتشار پست تا زمان تکمیل دسترسی API و مسیر ارسال انجام نمی‌شود.
        </p>
      </header>

      {error ? (
        <div role="alert" className="rounded-xl border border-danger-line bg-danger-soft px-4 py-3 text-sm text-danger-ink">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div role="status" className="rounded-xl border border-ok-line bg-ok-soft px-4 py-3 text-sm text-ok-ink">
          {notice}
        </div>
      ) : null}

      <div className="grid gap-4 xl:grid-cols-2">
        <section className="rounded-2xl border border-line bg-surface p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-bold text-ink">وضعیت اتصال</h2>
              <p className="mt-1 text-xs leading-5 text-muted">هیچ Client Secret یا توکنی در این صفحه نمایش داده نمی‌شود.</p>
            </div>
            <span className={`rounded-full px-3 py-1 text-xs font-bold ${status?.connected ? "bg-ok-soft text-ok-ink" : "bg-surface-3 text-muted"}`}>
              {loading ? "در حال بررسی…" : status ? status.connected ? "متصل" : "متصل نیست" : "نامشخص"}
            </span>
          </div>

          <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-xs">
            <dt className="text-muted">اعتبار توکن تا</dt>
            <dd className="font-medium text-ink">{formatExpiry(status?.expiresAt)}</dd>
            <dt className="text-muted">Scopeهای درخواستی</dt>
            <dd className="break-words font-mono text-ink">{status?.requestedScopes?.join(" ") || configuration?.scopes.join(" ") || "—"}</dd>
          </dl>

          {configuration ? (
            <div className="mt-5 rounded-xl bg-surface-2 p-4">
              <p className="mb-3 text-xs font-bold text-ink">پیش‌نیازهای سرور</p>
              <ul className="space-y-2">
                <Requirement label="LINKEDIN_CLIENT_ID تنظیم شده" ok={configuration.clientIdConfigured} />
                <Requirement label="LINKEDIN_CLIENT_SECRET تنظیم شده" ok={configuration.clientSecretConfigured} />
                <Requirement label="Redirect URI قالب معتبر دارد" ok={configuration.redirectUriConfigured} />
                <Requirement label="Scopeها معتبر و تنظیم شده‌اند" ok={configuration.scopesConfigured} />
                <Requirement label="درخواست w_organization_social تنظیم شده" ok={configuration.organizationPublishingScopeConfigured} />
                <Requirement label="کلید رمزگذاری توکن معتبر است" ok={configuration.encryptionKeyConfigured} />
                <Requirement label="ADMIN_ACCESS_KEY تنظیم شده" ok={configuration.adminAccessConfigured} />
              </ul>
            </div>
          ) : null}

          <div className="mt-5">
            <p className="text-xs font-bold text-ink">Redirect URI دقیق</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code dir="ltr" className="min-w-0 flex-1 break-all rounded-lg bg-surface-2 px-3 py-2 text-left font-mono text-[11px] text-ink">
                {status?.redirectUri ?? "https://ecoai-d22f.onrender.com/api/integrations/linkedin/callback"}
              </code>
              <button
                type="button"
                disabled={!status?.redirectUri}
                onClick={() => void copyRedirectUri()}
                className="rounded-lg border border-line px-3 py-2 text-xs font-bold text-ink-soft hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {copied ? "کپی شد" : "کپی"}
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-5 text-faint">همین URL را در LinkedIn Developer Portal → اپ Eco AI → Auth → Authorized redirect URLs ثبت کن.</p>
            {status && !status.redirectUri ? (
              <p className="mt-2 text-[11px] leading-5 text-warn-ink">LINKEDIN_REDIRECT_URI روی سرور معتبر نیست؛ مقدار صحیح بالا را در تنظیمات امن سرور ثبت کن.</p>
            ) : null}
          </div>

          <div className="mt-5 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!readyToConnect || loading || connecting}
              onClick={() => void startOAuthConnection()}
              className="rounded-xl bg-accent px-4 py-2.5 text-sm font-bold text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {connecting ? "در حال انتقال به LinkedIn…" : "اتصال به LinkedIn"}
            </button>
            <button
              type="button"
              onClick={() => void load()}
              className="rounded-xl border border-line px-4 py-2.5 text-sm font-bold text-ink-soft hover:bg-surface-2"
            >
              تازه‌سازی وضعیت
            </button>
          </div>
          {!readyToConnect && !loading ? (
            <p className="mt-3 text-[11px] leading-5 text-warn-ink">پیش از اتصال، موارد علامت‌خورده را در تنظیمات امن سرور کامل کن؛ مقادیر محرمانه را در چت یا مرورگر وارد نکن.</p>
          ) : null}
        </section>

        <section className="rounded-2xl border border-line bg-surface p-5">
          <h2 className="font-bold text-ink">صفحهٔ شرکت</h2>
          <p className="mt-1 text-xs leading-5 text-muted">لینک عمومی صفحه محرمانه نیست. شناسهٔ سازمان (URN) را اگر در دسترس داری وارد کن؛ فعلاً اختیاری است.</p>

          <form className="mt-4 space-y-4" onSubmit={saveCompanyPage}>
            <label className="block">
              <span className="mb-1.5 block text-xs font-bold text-ink-soft">لینک عمومی صفحهٔ شرکت</span>
              <input
                autoComplete="url"
                className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-left text-sm text-ink outline-none focus:border-accent"
                dir="ltr"
                onChange={(event) => setPageUrl(event.target.value)}
                placeholder="https://www.linkedin.com/company/your-company/"
                required
                type="url"
                value={pageUrl}
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-xs font-bold text-ink-soft">Organization ID یا URN (اختیاری)</span>
              <input
                className="w-full rounded-xl border border-line bg-surface px-3 py-2.5 text-left font-mono text-sm text-ink outline-none focus:border-accent"
                dir="ltr"
                onChange={(event) => setOrganizationUrn(event.target.value)}
                placeholder="123456789 یا urn:li:organization:123456789"
                value={organizationUrn}
              />
            </label>
            <button
              type="submit"
              disabled={saving || loading}
              className="rounded-xl border border-line px-4 py-2.5 text-sm font-bold text-ink-soft hover:bg-surface-2 disabled:opacity-50"
            >
              {saving ? "در حال ذخیره…" : "ذخیرهٔ لینک صفحه"}
            </button>
          </form>

          <div className="mt-5 rounded-xl border border-warn-line bg-warn-soft px-4 py-3 text-xs leading-5 text-warn-ink">
            داشتن نقش مدیر صفحه لازم است، اما به‌تنهایی مجوز API انتشار را تضمین نمی‌کند؛ scope سازمانی باید در اپ LinkedIn تأیید شده باشد.
          </div>
        </section>
      </div>
    </section>
  );
}
