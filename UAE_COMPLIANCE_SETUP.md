# UAE market + DHA compliance (patch U1) — setup

Branch: `feat/uae-compliance` (built on `fix/indic-language-checker` @ 28575db).

## How KOKAO knows if a user is Indian or UAE

Every workspace now has a **Country** (`tenants.country`: `IN` or `AE`). It's filled in this order:

1. **Owner's choice:** Settings → General → Country. This always wins (`country_source = user`).
2. **Geo-IP at signup:** read from the edge header (`cf-ipcountry`, `x-vercel-ip-country` or `x-appengine-country`) on the first signed-in request (`geo`). This only works when the app sits behind Cloudflare, Vercel or App Engine.
3. **Browser time zone:** on first load the web app sends the owner's time zone once (`Asia/Dubai` → AE, `Asia/Kolkata` → IN). This only fills an empty country and never overrides 1 or 2 (`timezone`).
4. **Nothing known:** the workspace is treated as **India**, so existing users see no change.

Team members' browsers never set the workspace country; only the owner's does.

**Per brand override:** Brand Kit → Compliance → "Practising in" can be India, Dubai (DHA), Abu Dhabi (DoH) or Other emirates (MOHAP). An Indian doctor with a Dubai clinic keeps two brand kits, which is also what DHA requires (a separate Dubai account).

## What changes for a UAE doctor

- A new rule pack, `uae-dha-medical-advertising@2026.11.1`, based on the DHA Standards for Medical Advertisement Content on Social Media (circular CIR-2026-00000144):
  - **Blocked:** absolute or exaggerated claims (the best, the only, safest, magic, miracle, guaranteed, 100%, no side effects, immediate results, including Arabic), unrealistic promises, fear and pressure, superiority or attacks on other providers, and implied DHA endorsement.
  - **Review:** testimonials and patient images (allowed only with written consent), before/after (same person, same lens, unedited, with a disclaimer), titles that must match the DHA licence, unverified numbers, promotions, and UAE culture and modesty.
- In the UAE, dentists and aesthetic clinics count as medical. They are still excluded in India.
- Chartered accountants keep the ICAI pack everywhere, because ICAI binds its members abroad.
- Error messages and labels say "DHA" for UAE packs instead of "NMC".
- Every video job freezes its jurisdiction with the pack, so in-flight jobs and old India jobs keep working.
- Abu Dhabi and the Northern Emirates use the DHA pack as a **baseline** for now. Get a lawyer to review before you sell there.

## Kill switch

`uaeMarket` is in Admin → Feature Controls and is on by default. When it's off, every workspace and brand uses the India rules, the Country setting is hidden, and UAE packs are not listed.

## Apply

### 1. Database (safe to run twice)

`scripts/kokao-update.sh` now applies this automatically. To run it by hand:

```sql
-- lib/db/sql/2026-11-30_tenant_country.sql
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS country_source text;
```

No brand-kit migration is needed: `jurisdiction` lives inside the brand kit's JSON payload, and its absence means "follow the workspace".

### 2. Code

```bash
bash scripts/kokao-update.sh feat/uae-compliance
```

The generated API clients are included. Re-run `pnpm --filter @workspace/api-spec run codegen` only if you edit `openapi.yaml` again.

## Not in this patch (next)

- **U1b:** medical-director approval step, compliance audit export, "DHA check passed" badge, and a free DHA Ad Checker page.
- **U2:** AED billing (gateway, VAT/TRN), which will read `tenants.country`.
- **U3:** Arabic voice and right-to-left captions.

## Files

- API: `lib/market.ts`, `lib/compliance/jurisdiction.ts`, `lib/compliance/rulePacks.ts` (DHA pack + regional registry), `lib/compliance/profile.ts`, `lib/compliance/index.ts`, `routes/me.ts` (`POST /me/country/detect`, `country` in `PATCH /me/settings`), `routes/compliance.ts`, `middlewares/requireTenant.ts`, `lib/featureFlags.ts`.
- Web: `lib/market.ts`, `components/brand-compliance.tsx`, `pages/settings.tsx`, `components/layout.tsx`.
- DB: `tenants.country`, `tenants.country_source`; `BrandCompliance.jurisdiction`; `FrozenJobCompliance.jurisdiction`.
- Tests: `lib/compliance/uae.test.ts`, `routes/meCountry.test.ts`.
