import assert from "node:assert/strict";
import test from "node:test";
import { parseLinkedInCompanyPageInput } from "../src/lib/linkedin/company-page-input.ts";

test("the owner's LinkedIn admin URL normalizes to the canonical company URL and organization URN", () => {
  assert.deepEqual(
    parseLinkedInCompanyPageInput({
      companyPageUrl: "https://www.linkedin.com/company/147116980/admin",
      organizationUrn: "147116980",
    }),
    {
      companyPageUrl: "https://www.linkedin.com/company/147116980/",
      organizationUrn: "urn:li:organization:147116980",
    },
  );
});

test("company-page settings normalize public LinkedIn company URLs and numeric organization IDs", () => {
  assert.deepEqual(
    parseLinkedInCompanyPageInput({
      companyPageUrl: "https://de.linkedin.com/company/eco-ai/about/?trk=profile&originalSubdomain=de#details",
      organizationUrn: " 123456789 ",
    }),
    {
      companyPageUrl: "https://www.linkedin.com/company/eco-ai/",
      organizationUrn: "urn:li:organization:123456789",
    },
  );

  assert.deepEqual(
    parseLinkedInCompanyPageInput({
      companyPageUrl: "https://www.linkedin.com/company/eco.ai/",
      organizationUrn: "urn:li:organization:987654321",
    }),
    {
      companyPageUrl: "https://www.linkedin.com/company/eco.ai/",
      organizationUrn: "urn:li:organization:987654321",
    },
  );
});

test("company-page settings reject insecure, unrelated, or malformed LinkedIn URLs", () => {
  for (const companyPageUrl of [
    "",
    "not a url",
    "http://www.linkedin.com/company/eco-ai/",
    "https://linkedin.com.evil.example/company/eco-ai/",
    "https://www.linkedin.com/in/someone/",
    "https://user:password@www.linkedin.com/company/eco-ai/",
    "https://www.linkedin.com/company/%2Fadmin/",
  ]) {
    assert.throws(() => parseLinkedInCompanyPageInput({ companyPageUrl }), undefined, companyPageUrl);
  }
});

test("company-page settings accept an omitted URN but reject malformed organization IDs", () => {
  for (const organizationUrn of [undefined, "", "   "]) {
    assert.deepEqual(parseLinkedInCompanyPageInput({ companyPageUrl: "https://www.linkedin.com/company/eco-ai/", organizationUrn }), {
      companyPageUrl: "https://www.linkedin.com/company/eco-ai/",
      organizationUrn: null,
    });
  }
  for (const organizationUrn of ["123 abc", "urn:li:person:123", "urn:li:organization:", "-12"]) {
    assert.throws(
      () => parseLinkedInCompanyPageInput({ companyPageUrl: "https://www.linkedin.com/company/eco-ai/", organizationUrn }),
      undefined,
      organizationUrn,
    );
  }
});
