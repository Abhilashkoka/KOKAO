import { describe, expect, it } from "vitest";
import type { BrandKitPayload } from "@workspace/db";
import { checkCompliance } from "./check";
import { freezeCompliance, resolveCompliance, thawCompliance, detectProfessionIn } from "./profile";
import { regulatorShortName, resolveJurisdiction } from "./jurisdiction";
import { NMC_RULE_PACK, UAE_MEDICAL_RULE_PACK, rulePackFor, rulePackVersion } from "./rulePacks";
import { countryFromTimeZone, effectiveCountry, normaliseCountry } from "../market";

function payload(industry: string, compliance?: Partial<NonNullable<BrandKitPayload["compliance"]>>): BrandKitPayload {
  return {
    identity: { brand_name: "X", brand_slug: "x", tagline: "", description: "", industry, audience: [] },
    brand_controls: { approved: true, approval_status: "approved", allowed_use_cases: [], restricted_terms: [] },
    ...(compliance
      ? {
          compliance: {
            profession: "none",
            source: "auto",
            confirmed_at: null,
            facts: {
              practitioner_name: "", registration_number: "", registering_body: "",
              qualifications: [], services: [], practice_address: "", verified_claims: [],
            },
            extra_negative_terms: [],
            ...compliance,
          },
        }
      : {}),
  } as unknown as BrandKitPayload;
}

describe("market detection", () => {
  it("accepts only supported markets", () => {
    expect(normaliseCountry("ae")).toBe("AE");
    expect(normaliseCountry("IN")).toBe("IN");
    expect(normaliseCountry("US")).toBeNull();
    expect(normaliseCountry(null)).toBeNull();
  });
  it("maps browser time zones", () => {
    expect(countryFromTimeZone("Asia/Dubai")).toBe("AE");
    expect(countryFromTimeZone("Asia/Calcutta")).toBe("IN");
    expect(countryFromTimeZone("Europe/London")).toBeNull();
  });
  it("treats an unknown market as India", () => {
    expect(effectiveCountry(null)).toBe("IN");
    expect(effectiveCountry("AE")).toBe("AE");
  });
});

describe("jurisdiction resolution", () => {
  it("brand kit choice wins over the workspace country", () => {
    expect(resolveJurisdiction({ jurisdiction: "AE-AZ" }, "IN")).toBe("AE-AZ");
    expect(resolveJurisdiction({ jurisdiction: "IN" }, "AE")).toBe("IN");
  });
  it("follows the workspace country, defaulting UAE to Dubai", () => {
    expect(resolveJurisdiction(null, "AE")).toBe("AE-DU");
    expect(resolveJurisdiction({ jurisdiction: null }, null)).toBe("IN");
  });
  it("is always India when the UAE switch is off", () => {
    expect(resolveJurisdiction({ jurisdiction: "AE-DU" }, "AE", false)).toBe("IN");
  });
});

describe("pack selection", () => {
  it("keeps Indian workspaces on NMC exactly as before", () => {
    const effective = resolveCompliance(payload("Dermatologist"));
    expect(effective?.pack.id).toBe(NMC_RULE_PACK.id);
    expect(effective?.jurisdiction).toBe("IN");
  });
  it("puts UAE doctors on the DHA pack", () => {
    const effective = resolveCompliance(payload("Dermatologist"), null, { country: "AE" });
    expect(effective?.pack.id).toBe(UAE_MEDICAL_RULE_PACK.id);
    expect(effective?.jurisdiction).toBe("AE-DU");
  });
  it("keeps chartered accountants on ICAI in the UAE", () => {
    expect(rulePackFor("chartered_accountant", "AE").id).toBe("icai-ca-advertising");
  });
  it("counts dentists and aesthetic clinics as medical only in the UAE", () => {
    expect(detectProfessionIn("IN", "Dental clinic")).toBeNull();
    expect(detectProfessionIn("AE", "Dental clinic")).toBe("medical");
    expect(detectProfessionIn("AE", "Aesthetic clinic in Jumeirah")).toBe("medical");
  });
  it("freezes and thaws the jurisdiction with the job", () => {
    const frozen = freezeCompliance(resolveCompliance(payload("IVF clinic"), null, { country: "AE" }), 7)!;
    expect(frozen.jurisdiction).toBe("AE-DU");
    expect(frozen.packId).toBe(UAE_MEDICAL_RULE_PACK.id);
    const thawed = thawCompliance(frozen)!;
    expect(thawed.pack.id).toBe(UAE_MEDICAL_RULE_PACK.id);
    expect(rulePackVersion(frozen.packId, frozen.packVersion)).not.toBeNull();
  });
  it("thaws old India jobs without a jurisdiction", () => {
    const frozen = freezeCompliance(resolveCompliance(payload("Doctor")), 1)!;
    delete (frozen as { jurisdiction?: string }).jurisdiction;
    expect(thawCompliance(frozen)?.jurisdiction).toBe("IN");
  });
});

describe("DHA rule pack", () => {
  const uae = resolveCompliance(payload("Dermatologist"), null, { country: "AE" })!;
  const check = (text: string) => checkCompliance([{ field: "spoken", location: "Scene 1", text }], uae)!;

  it.each([
    "We are the best skin clinic in Dubai",
    "Miracle results for your skin",
    "100% safe laser treatment",
    "No side effects at all",
    "See immediate results after one session",
    "Guaranteed success",
    "Book before it's too late",
    "Our DHA approved treatment",
  ])("blocks: %s", (text) => {
    expect(check(text).blocking).toBeGreaterThan(0);
  });

  it.each([
    "نحن الأفضل في دبي",
    "نتائج فورية من الجلسة الأولى",
    "علاج بدون آثار جانبية",
    "نتائج مضمونة",
  ])("blocks Arabic: %s", (text) => {
    expect(check(text).blocking).toBeGreaterThan(0);
  });

  it("asks for review, not a block, on testimonials and before/after", () => {
    const report = check("Here are before and after photos and patient reviews");
    expect(report.blocking).toBe(0);
    expect(report.review).toBeGreaterThan(0);
  });

  it("passes calm educational copy", () => {
    const report = check(
      "Acne affects many adults. A licensed dermatologist can explain the options that may suit you. Results vary from person to person.",
    );
    expect(report.blocking).toBe(0);
  });

  it("names DHA in user-facing errors", () => {
    expect(regulatorShortName(freezeCompliance(uae, 1))).toBe("DHA");
    expect(regulatorShortName(freezeCompliance(resolveCompliance(payload("Doctor")), 1))).toBe("NMC");
  });
});
