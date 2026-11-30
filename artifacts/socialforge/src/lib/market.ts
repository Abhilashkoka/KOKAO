import { useEffect, useRef } from "react";
import { detectWorkspaceCountry, type MeProfile } from "@workspace/api-client-react";

/** Markets KOKAO serves. Mirrors SUPPORTED_COUNTRIES on the server. */
export const MARKET_OPTIONS = [
  { value: "IN", label: "India" },
  { value: "AE", label: "United Arab Emirates" },
] as const;
export type MarketCountry = (typeof MARKET_OPTIONS)[number]["value"];

/** Where a brand practises; decides the regulator's rule pack. */
export const JURISDICTION_OPTIONS = [
  { value: "IN", label: "India (NMC / ICAI)", region: "IN" },
  { value: "AE-DU", label: "Dubai (DHA)", region: "AE" },
  { value: "AE-AZ", label: "Abu Dhabi (DoH)", region: "AE" },
  { value: "AE-NE", label: "Other emirates (MOHAP)", region: "AE" },
] as const;
export type Jurisdiction = (typeof JURISDICTION_OPTIONS)[number]["value"];

export function jurisdictionForCountry(country: string | null | undefined): Jurisdiction {
  return country === "AE" ? "AE-DU" : "IN";
}

export function regionOfJurisdiction(j: Jurisdiction): "IN" | "AE" {
  return j === "IN" ? "IN" : "AE";
}

/** Short regulator name for UI labels ("DHA check", "NMC check"). */
export function regulatorShort(
  value: { profession?: string | null; packId?: string | null } | null | undefined,
): string {
  if (value?.packId?.startsWith("uae-")) return "DHA";
  return value?.profession === "medical" ? "NMC" : "ICAI";
}

/**
 * Once per session, when the workspace has no stored market yet, tell the
 * server the browser's time zone so a Dubai owner starts on UAE rules
 * without a settings visit. The server only fills an empty country, only
 * for the owner, and never overrides geo-IP or a manual choice.
 * Uses the plain request function (no React Query) so the app shell does
 * not depend on a query client for this best-effort call.
 */
export function useWorkspaceCountryDetection(
  me: MeProfile | undefined,
  enabled: boolean,
  onDetected?: () => void,
) {
  const sent = useRef(false);
  useEffect(() => {
    if (!enabled || sent.current || !me?.tenant) return;
    if (me.tenant.country || (me.team?.role && me.team.role !== "owner")) return;
    let timeZone = "";
    try {
      timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
    } catch {
      return;
    }
    if (!timeZone) return;
    sent.current = true;
    Promise.resolve(detectWorkspaceCountry({ timeZone }))
      .then((tenant) => {
        if (tenant?.country) onDetected?.();
      })
      .catch(() => {
        // Best effort: the owner can still pick the country in Settings.
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, me]);
}
