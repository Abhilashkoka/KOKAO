import type { BrandCompliance, ComplianceJurisdiction } from "@workspace/db";
import { normaliseCountry } from "../market";
import type { ComplianceRegion } from "./rulePacks";

export const JURISDICTIONS: readonly ComplianceJurisdiction[] = ["IN", "AE-DU", "AE-AZ", "AE-NE"];

export const JURISDICTION_LABELS: Record<ComplianceJurisdiction, string> = {
  IN: "India",
  "AE-DU": "Dubai (DHA)",
  "AE-AZ": "Abu Dhabi (DoH)",
  "AE-NE": "Other emirates (MOHAP)",
};

export function isJurisdiction(value: unknown): value is ComplianceJurisdiction {
  return typeof value === "string" && (JURISDICTIONS as readonly string[]).includes(value);
}

export function regionOf(jurisdiction: ComplianceJurisdiction): ComplianceRegion {
  return jurisdiction === "IN" ? "IN" : "AE";
}

/**
 * Default jurisdiction for a workspace country. A UAE workspace defaults to
 * Dubai, the emirate with the published social-media standard; the brand kit
 * can pick Abu Dhabi or the other emirates.
 */
export function jurisdictionForCountry(country: string | null | undefined): ComplianceJurisdiction {
  return normaliseCountry(country) === "AE" ? "AE-DU" : "IN";
}

/**
 * Brand kit choice wins; otherwise the workspace country; otherwise India.
 * `uaeEnabled` = the `uaeMarket` kill switch: when off, everything is India.
 */
export function resolveJurisdiction(
  saved: Pick<BrandCompliance, "jurisdiction"> | null | undefined,
  workspaceCountry: string | null | undefined,
  uaeEnabled = true,
): ComplianceJurisdiction {
  if (!uaeEnabled) return "IN";
  if (isJurisdiction(saved?.jurisdiction)) return saved!.jurisdiction!;
  return jurisdictionForCountry(workspaceCountry);
}

/**
 * Short regulator name for user-facing error messages ("This post breaks
 * DHA advertising rules"). Works on reports, frozen job snapshots and
 * effective profiles alike — anything carrying a profession and pack id.
 */
export function regulatorShortName(
  value: { profession?: string | null; packId?: string | null; pack?: { id: string } | null } | null | undefined,
): string {
  const packId = value?.packId ?? value?.pack?.id ?? "";
  if (packId.startsWith("uae-")) return "DHA";
  return value?.profession === "medical" ? "NMC" : "ICAI";
}
