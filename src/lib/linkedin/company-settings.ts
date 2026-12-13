import { db } from "@/db";
import { linkedinCompanyPageSettings } from "@/db/schema";
import { eq } from "drizzle-orm";
import type { LinkedInCompanyPageInput } from "./company-page-input";

const COMPANY_SETTINGS_ID = "company-page";

export type LinkedInCompanyPageSettings = {
  companyPageUrl: string | null;
  organizationUrn: string | null;
};

export async function readLinkedInCompanyPageSettings(): Promise<LinkedInCompanyPageSettings> {
  const [row] = await db
    .select({ companyPageUrl: linkedinCompanyPageSettings.companyPageUrl, organizationUrn: linkedinCompanyPageSettings.organizationUrn })
    .from(linkedinCompanyPageSettings)
    .where(eq(linkedinCompanyPageSettings.id, COMPANY_SETTINGS_ID))
    .limit(1);

  return {
    companyPageUrl: row?.companyPageUrl ?? null,
    organizationUrn: row?.organizationUrn ?? null,
  };
}

export async function saveLinkedInCompanyPageSettings(input: LinkedInCompanyPageInput): Promise<void> {
  const now = new Date();
  await db
    .insert(linkedinCompanyPageSettings)
    .values({
      id: COMPANY_SETTINGS_ID,
      companyPageUrl: input.companyPageUrl,
      organizationUrn: input.organizationUrn,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: linkedinCompanyPageSettings.id,
      set: {
        companyPageUrl: input.companyPageUrl,
        organizationUrn: input.organizationUrn,
        updatedAt: now,
      },
    });
}
