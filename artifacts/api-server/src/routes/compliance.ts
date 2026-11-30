import { Router, type IRouter, type Request, type Response } from "express";
import type { BrandKitPayload } from "@workspace/db";
import {
  CheckComplianceTextBody,
  DetectComplianceProfessionBody,
} from "@workspace/api-zod";
import { loadActivePayload } from "../lib/brandKit/service";
import {
  ALL_RULE_PACKS,
  checkCompliance,
  detectProfessionIn,
  isJurisdiction,
  regionOf,
  resolveCompliance,
  resolveJurisdiction,
  tenantComplianceContext,
  runSemanticReview,
  ComplianceUnavailableError,
  type ComplianceRulePack,
} from "../lib/compliance";

/**
 * Profession compliance (NMC / ICAI) for the Brand Kit editor:
 *   GET  /brand-kits/compliance/rule-packs  — what each pack enforces
 *   POST /brand-kits/compliance/detect      — Business/Industry → profession
 *   POST /brand-kits/compliance/check       — run the negative list on text
 * Mounted before the brand-kit router so "compliance" never parses as :id.
 */
const router: IRouter = Router();

export function publicRulePack(pack: ComplianceRulePack) {
  return {
    id: pack.id,
    version: pack.version,
    profession: pack.profession,
    region: pack.region,
    label: pack.label,
    regulator: pack.regulator,
    summary: pack.summary,
    sources: pack.sources.map((s) => ({ title: s.title, url: s.url, note: s.note ?? null })),
    rules: pack.rules.map((r) => ({
      id: r.id,
      title: r.title,
      source: r.source,
      severity: r.severity,
      instruction: r.instruction,
      fields: r.fields,
    })),
    visualNegatives: pack.visualNegatives,
  };
}

router.get("/brand-kits/compliance/rule-packs", async (_req: Request, res: Response) => {
  // UAE packs are only listed while the UAE switch is on.
  const uae = await tenantComplianceContext(_req.tenantId).then((c) => c.uaeEnabled).catch(() => false);
  res.json(ALL_RULE_PACKS.filter((pack) => uae || pack.region === "IN").map(publicRulePack));
});

router.post("/brand-kits/compliance/detect", async (req: Request, res: Response) => {
  const parsed = DetectComplianceProfessionBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }
  const context = await tenantComplianceContext(req.tenantId);
  const requested = isJurisdiction(parsed.data.jurisdiction) ? { jurisdiction: parsed.data.jurisdiction } : null;
  const jurisdiction = resolveJurisdiction(requested, context.country, context.uaeEnabled);
  res.json({
    profession: detectProfessionIn(regionOf(jurisdiction), parsed.data.industry, parsed.data.description ?? null),
  });
});

router.post("/brand-kits/compliance/check", async (req: Request, res: Response) => {
  const parsed = CheckComplianceTextBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }
  const body = parsed.data;
  // Start from the saved kit (tenant-scoped), then overlay unsaved editor
  // state so the user can test a profile before saving it.
  const saved = body.brandKitId != null ? await loadActivePayload(req.tenantId, body.brandKitId) : null;
  if (body.brandKitId != null && !saved) {
    res.status(404).json({ error: "Brand kit not found." });
    return;
  }
  const payload = {
    ...(saved?.payload ?? {}),
    identity: {
      ...(saved?.payload.identity ?? {}),
      industry: body.industry ?? saved?.payload.identity.industry ?? "",
      description: saved?.payload.identity.description ?? "",
    },
    brand_controls: {
      ...(saved?.payload.brand_controls ?? {}),
      restricted_terms: body.restrictedTerms ?? saved?.payload.brand_controls.restricted_terms ?? [],
    },
    compliance: body.compliance !== undefined ? body.compliance : (saved?.payload.compliance ?? null),
  } as BrandKitPayload;
  const field = body.field ?? "caption";
  const items = [{ field, location: "Text", text: body.text }];
  const context = await tenantComplianceContext(req.tenantId);
  const effective = resolveCompliance(payload, null, { country: context.country, uaeEnabled: context.uaeEnabled });
  const report = checkCompliance(items, effective);
  if (!report || !body.deep || report.blocking > 0) {
    res.json(report);
    return;
  }
  try {
    const reviewed = await runSemanticReview({
      tenantId: req.tenantId,
      items,
      compliance: effective!,
      operationKey: `brand-kit-test:${req.tenantId}:${Date.now()}`,
    });
    const findings = [...report.findings, ...reviewed.findings];
    res.json({
      ...report,
      findings,
      blocking: findings.filter((f) => f.severity === "block").length,
      review: findings.filter((f) => f.severity === "review").length,
      aiReview: { required: true, upToDate: true, reviewedAt: reviewed.reviewedAt },
    });
  } catch (error) {
    if (error instanceof ComplianceUnavailableError) {
      res.status(503).json({ error: error.message, code: error.code });
      return;
    }
    throw error;
  }
});

export default router;
