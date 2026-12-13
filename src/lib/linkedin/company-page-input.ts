export type LinkedInCompanyPageInput = {
  companyPageUrl: string;
  organizationUrn: string | null;
};

/** Normalize a public LinkedIn company URL and optional numeric organization ID/URN. */
export function parseLinkedInCompanyPageInput(input: {
  companyPageUrl?: unknown;
  organizationUrn?: unknown;
}): LinkedInCompanyPageInput {
  if (typeof input.companyPageUrl !== "string" || !input.companyPageUrl.trim()) {
    throw new Error("لینک عمومی صفحهٔ شرکت LinkedIn را وارد کنید.");
  }

  let url: URL;
  try {
    url = new URL(input.companyPageUrl.trim());
  } catch {
    throw new Error("لینک صفحه باید یک URL کامل و معتبر باشد.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !/^(?:[a-z0-9-]+\.)*linkedin\.com$/i.test(url.hostname)
  ) {
    throw new Error("لینک باید از دامنهٔ امن linkedin.com باشد.");
  }

  const match = url.pathname.match(/^\/company\/([^/]+)(?:\/.*)?\/?$/i);
  if (!match) {
    throw new Error("لینک باید به صفحهٔ شرکت با قالب linkedin.com/company/... اشاره کند.");
  }
  let slug: string;
  try {
    slug = decodeURIComponent(match[1]);
  } catch {
    throw new Error("شناسهٔ صفحه در لینک معتبر نیست.");
  }
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(slug)) {
    throw new Error("شناسهٔ صفحه در لینک معتبر نیست.");
  }

  let organizationUrn: string | null = null;
  if (input.organizationUrn !== undefined && input.organizationUrn !== null) {
    if (typeof input.organizationUrn !== "string") {
      throw new Error("شناسهٔ سازمان باید عدد یا URN معتبر باشد.");
    }
    const rawUrn = input.organizationUrn.trim();
    if (rawUrn) {
      const numericId = rawUrn.match(/^\d+$/)?.[0];
      if (numericId) {
        organizationUrn = `urn:li:organization:${numericId}`;
      } else if (/^urn:li:organization:\d+$/.test(rawUrn)) {
        organizationUrn = rawUrn;
      } else {
        throw new Error("شناسهٔ سازمان باید عدد باشد یا با urn:li:organization: شروع شود.");
      }
    }
  }

  return {
    companyPageUrl: `https://www.linkedin.com/company/${slug}/`,
    organizationUrn,
  };
}
