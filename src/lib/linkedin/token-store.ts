import { db } from "@/db";
import { linkedinConnections } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decryptLinkedInToken, encryptLinkedInToken } from "./token-crypto";

const COMPANY_CONNECTION_ID = "company-page";

export type LinkedInTokenSet = {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt: Date;
  scopes: string[];
};

export async function saveLinkedInTokenSet(tokens: LinkedInTokenSet): Promise<void> {
  const now = new Date();
  const accessTokenCiphertext = encryptLinkedInToken(tokens.accessToken);
  const refreshTokenCiphertext = tokens.refreshToken ? encryptLinkedInToken(tokens.refreshToken) : null;
  await db
    .insert(linkedinConnections)
    .values({
      id: COMPANY_CONNECTION_ID,
      accessTokenCiphertext,
      refreshTokenCiphertext,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      connectedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: linkedinConnections.id,
      set: {
        accessTokenCiphertext,
        refreshTokenCiphertext,
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
        connectedAt: now,
        updatedAt: now,
      },
    });
}

export async function loadLinkedInTokenSet(): Promise<LinkedInTokenSet | null> {
  const [row] = await db
    .select({
      accessTokenCiphertext: linkedinConnections.accessTokenCiphertext,
      refreshTokenCiphertext: linkedinConnections.refreshTokenCiphertext,
      expiresAt: linkedinConnections.expiresAt,
      scopes: linkedinConnections.scopes,
    })
    .from(linkedinConnections)
    .where(eq(linkedinConnections.id, COMPANY_CONNECTION_ID))
    .limit(1);

  if (!row) return null;
  return {
    accessToken: decryptLinkedInToken(row.accessTokenCiphertext),
    refreshToken: row.refreshTokenCiphertext ? decryptLinkedInToken(row.refreshTokenCiphertext) : null,
    expiresAt: row.expiresAt,
    scopes: row.scopes,
  };
}

export async function readLinkedInConnectionStatus(): Promise<{
  connected: boolean;
  expiresAt: string | null;
  requestedScopes: string[];
}> {
  const [row] = await db
    .select({ expiresAt: linkedinConnections.expiresAt, scopes: linkedinConnections.scopes })
    .from(linkedinConnections)
    .where(eq(linkedinConnections.id, COMPANY_CONNECTION_ID))
    .limit(1);

  if (!row) return { connected: false, expiresAt: null, requestedScopes: [] };
  return {
    connected: row.expiresAt.getTime() > Date.now(),
    expiresAt: row.expiresAt.toISOString(),
    requestedScopes: row.scopes,
  };
}
