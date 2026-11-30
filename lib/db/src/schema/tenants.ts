import {
  pgTable,
  text,
  serial,
  timestamp,
  boolean,
  integer,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const tenantsTable = pgTable("tenants", {
  id: serial("id").primaryKey(),
  clerkUserId: text("clerk_user_id").notNull().unique(),
  email: text("email"),
  name: text("name").notNull(),
  plan: text("plan").notNull().default("free"),
  // Which billing rail funds this workspace's AI generations:
  //   "quota"  — the monthly plan quota, then prepaid unit credits (default,
  //              and exactly what every workspace did before the wallet)
  //   "wallet" — the prepaid rupee wallet (wallet_balances), charged the real
  //              provider cost plus the platform fee per generation
  // Only ever consulted while the `wallet` platform switch is on, so flipping
  // that switch off restores quota behaviour for everyone without a migration.
  billingMode: text("billing_mode").notNull().default("quota"),
  // Set when a superadmin manually picks this workspace's billing mode.
  // While set, plan changes do NOT re-apply the plan's default billing mode
  // — the manual choice wins until an admin changes it again.
  billingModeOverriddenAt: timestamp("billing_mode_overridden_at", {
    withTimezone: true,
  }),
  aiModel: text("ai_model").notNull().default("gpt-5.4"),
  industry: text("industry"),
  // Market the workspace operates in, as an ISO-3166 alpha-2 code ("IN",
  // "AE"). Decides which regulator's compliance rules apply by default and,
  // later, the billing currency and tax. null = not known yet → treated as
  // India, which is what every workspace was before UAE support.
  country: text("country"),
  // How `country` was set: "geo" (edge geo-IP header at signup),
  // "timezone" (browser time zone), "user" (owner chose it) or "admin".
  countrySource: text("country_source"),
  brandOnboardingComplete: boolean("brand_onboarding_complete")
    .notNull()
    .default(false),
  isSuperadmin: boolean("is_superadmin").notNull().default(false),
  // Per-workspace team seat override granted by a superadmin (via an approved
  // seat request). null = use the plan's default teamSeats allotment.
  seatLimit: integer("seat_limit"),
  // Per-tenant override for the canvas-design image prompt skill.
  // null = follow the global design_skill_settings switch.
  designSkillEnabled: boolean("design_skill_enabled"),
  // Optional spend guardrails for the paid-media module, in minor currency
  // units. Enforced server-side when an ads draft is created: a draft whose
  // proposed daily/lifetime budget exceeds the cap is rejected outright.
  // null = no cap. Only the workspace owner may change these.
  adsMaxDailyBudget: integer("ads_max_daily_budget"),
  adsMaxLifetimeBudget: integer("ads_max_lifetime_budget"),
  // Set when a superadmin manually overrides the tenant's plan. While set,
  // Razorpay subscription webhooks must NOT sync the plan (admin override
  // wins). Cleared when the tenant takes a billing action themselves
  // (subscribe verification, switch to pay-as-you-go).
  planOverriddenAt: timestamp("plan_overridden_at", { withTimezone: true }),
  // Set exactly once when the automatic signup credit bundle is granted to a
  // freshly provisioned workspace. The grant transaction flips this column
  // NULL -> now() as its once-only guard, so a workspace can never receive
  // the signup bonus twice — even under concurrent first requests.
  signupCreditsGrantedAt: timestamp("signup_credits_granted_at", {
    withTimezone: true,
  }),
  // Set when the workspace dismisses the "first post" getting-started nudge
  // on the dashboard. NULL = never dismissed (the nudge may render whenever
  // the tenant hasn't published yet).
  firstPostNudgeDismissedAt: timestamp("first_post_nudge_dismissed_at", {
    withTimezone: true,
  }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export const insertTenantSchema = createInsertSchema(tenantsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertTenant = z.infer<typeof insertTenantSchema>;
export type Tenant = typeof tenantsTable.$inferSelect;
