import type { Request } from "express";
import { geoFromRequest } from "./analytics";

/**
 * Which market (country) a workspace operates in.
 *
 * KOKAO serves India and the UAE. The market decides the default compliance
 * regulator (NMC/ICAI vs DHA) and, in later patches, billing currency and tax.
 *
 * How a workspace's market is known, strongest signal first:
 *   1. "user"/"admin" — the owner picked it in Settings (or an admin set it).
 *   2. "geo"          — the edge geo-IP header on the first signed-in request
 *                       (Cloudflare / Vercel / App Engine; absent when the app
 *                       is not behind one of them).
 *   3. "timezone"     — the browser's time zone, sent once by the web app when
 *                       no market is stored yet.
 *   4. nothing        — treated as India, which is what every workspace was
 *                       before UAE support.
 * A brand kit can still override the jurisdiction for its own content (an
 * Indian doctor with a Dubai clinic keeps two kits, as DHA requires).
 */
export const SUPPORTED_COUNTRIES = ["IN", "AE"] as const;
export type MarketCountry = (typeof SUPPORTED_COUNTRIES)[number];
export type CountrySource = "geo" | "timezone" | "user" | "admin";

export const DEFAULT_COUNTRY: MarketCountry = "IN";

export function normaliseCountry(value: string | null | undefined): MarketCountry | null {
  const code = value?.trim().toUpperCase();
  return (SUPPORTED_COUNTRIES as readonly string[]).includes(code ?? "") ? (code as MarketCountry) : null;
}

const TIMEZONE_COUNTRY: Record<string, MarketCountry> = {
  "Asia/Kolkata": "IN",
  "Asia/Calcutta": "IN",
  "Asia/Dubai": "AE",
};

export function countryFromTimeZone(timeZone: string | null | undefined): MarketCountry | null {
  return timeZone ? (TIMEZONE_COUNTRY[timeZone.trim()] ?? null) : null;
}

/** Geo-IP country from trusted edge headers, if it is a supported market. */
export function countryFromRequest(req: Request): MarketCountry | null {
  return normaliseCountry(geoFromRequest(req).country);
}

/** The market to act on for a stored (possibly unknown) tenant country. */
export function effectiveCountry(stored: string | null | undefined): MarketCountry {
  return normaliseCountry(stored) ?? DEFAULT_COUNTRY;
}
