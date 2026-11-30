import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import request from "supertest";
import express, { type Express } from "express";

vi.mock("@clerk/express", async () => {
  const { authState } = await import("../test/authState");
  return {
    getAuth: () =>
      authState.userId ? { userId: authState.userId, sessionClaims: { userId: authState.userId } } : {},
    clerkClient: {
      users: {
        getUser: async (id: string) => {
          const u = authState.users[id];
          if (!u) throw new Error("user not found");
          return u;
        },
      },
    },
    clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

import { db, pool, tenantsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { requireTenant } from "../middlewares/requireTenant";
import meRouter from "./me";
import { resetAuthState, actAs } from "../test/authState";
import { createTenant, deleteTenant } from "../test/dbHelpers";

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { log: Record<string, () => void> }).log = { info() {}, error() {}, warn() {}, debug() {} };
    next();
  });
  app.use("/api", requireTenant, meRouter);
  return app;
}
const app = buildApp();

afterAll(async () => {
  await pool.end();
});
beforeEach(() => resetAuthState());

async function countryOf(tenantId: number) {
  const [row] = await db
    .select({ country: tenantsTable.country, source: tenantsTable.countrySource })
    .from(tenantsTable)
    .where(eq(tenantsTable.id, tenantId));
  return row;
}

describe("workspace country", () => {
  it("fills an empty country from the owner's browser time zone", async () => {
    const t = await createTenant();
    try {
      actAs(t.clerkUserId);
      const res = await request(app).post("/api/me/country/detect").send({ timeZone: "Asia/Dubai" });
      expect(res.status).toBe(200);
      expect(res.body.country).toBe("AE");
      expect(await countryOf(t.tenantId)).toEqual({ country: "AE", source: "timezone" });
    } finally {
      await deleteTenant(t.tenantId);
    }
  });

  it("never overrides a country the owner already chose", async () => {
    const t = await createTenant();
    try {
      await db.update(tenantsTable).set({ country: "IN", countrySource: "user" }).where(eq(tenantsTable.id, t.tenantId));
      actAs(t.clerkUserId);
      const res = await request(app).post("/api/me/country/detect").send({ timeZone: "Asia/Dubai" });
      expect(res.status).toBe(200);
      expect(await countryOf(t.tenantId)).toEqual({ country: "IN", source: "user" });
    } finally {
      await deleteTenant(t.tenantId);
    }
  });

  it("ignores time zones outside supported markets", async () => {
    const t = await createTenant();
    try {
      actAs(t.clerkUserId);
      await request(app).post("/api/me/country/detect").send({ timeZone: "Europe/London" });
      expect((await countryOf(t.tenantId))?.country).toBeNull();
    } finally {
      await deleteTenant(t.tenantId);
    }
  });

  it("lets the owner set the country in settings and marks it manual", async () => {
    const t = await createTenant();
    try {
      actAs(t.clerkUserId);
      const res = await request(app).patch("/api/me/settings").send({ country: "AE" });
      expect(res.status).toBe(200);
      expect(res.body.country).toBe("AE");
      expect(res.body.countrySource).toBe("user");
      const bad = await request(app).patch("/api/me/settings").send({ country: "US" });
      expect(bad.status).toBe(400);
    } finally {
      await deleteTenant(t.tenantId);
    }
  });
});
