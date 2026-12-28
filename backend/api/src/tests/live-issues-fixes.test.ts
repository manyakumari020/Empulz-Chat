import { describe, expect, it, vi } from "vitest";
import type { FastifyReply, FastifyRequest } from "fastify";
import { buildApp } from "../app.js";
import { signAccessToken } from "../auth/jwt.js";
import { buildRefreshCookieOptions } from "../auth/cookies.js";
import { extractClientIp } from "../auth/rate-limiter.js";
import { extractGoogleDriveTargets, fetchGoogleDriveMetadata } from "../integrations/gdrive-unfurl.js";
import { extractGenericUrls } from "../integrations/generic-unfurl.js";
import { createMemoryValkeyClient } from "../realtime/memory-valkey.js";
import { createErrorReporter } from "../observability/sentry.js";
import { handleUserGoogleCalendarCallback } from "../integrations/google/routes.js";
import { normalizeChannelName } from "../importer/types.js";

const testConfig = {
  NODE_ENV: "test" as const,
  PORT: 4000,
  LOG_LEVEL: "info" as const,
  WEB_ORIGIN: "http://localhost:5173",
  DATABASE_URL: "postgresql://empulz_app:empulz_app_dev_password@localhost:5433/empulz_chat",
  DATABASE_MIGRATION_URL: "postgresql://empulz:empulz_dev_password@localhost:5433/empulz_chat",
  VALKEY_URL: "redis://localhost:6380",
  AUTO_VERIFY_EMAIL: true,
  JWT_ACCESS_SECRET: "k8xL9pQ2mZ4vB7cD1eF3aH5jK6nM8oP0qR2sT4uV6wX8",
  JWT_REFRESH_SECRET: "y9zB1cD3eF5gH7jK9mN1oP3qR5sT7uV9wX1yZ3aB5cD7",
  GITHUB_REDIRECT_URI: "http://localhost:4000/api/v1/integrations/github/callback",
  GOOGLE_REDIRECT_URI: "http://localhost:4000/api/v1/integrations/google/callback",
};

describe("Live Issues Fixes (Cookies, Cache-Control, MemoryValkey NX)", () => {
  it("normalizes workspace slugs and uses a safe fallback for punctuation-only names", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const client = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes("INSERT INTO workspaces")) {
          return {
            rows: [
              {
                id: values?.[0],
                slug: values?.[1],
                name: values?.[2],
                created_at: new Date("2026-01-01T00:00:00.000Z"),
              },
            ],
          };
        }
        if (sql.includes("SELECT id FROM users WHERE is_super_admin")) {
          return { rows: [{ id: userId }] };
        }
        if (sql.includes("INSERT INTO channels")) return { rows: [{ id: "33333333-3333-4333-8333-333333333333" }] };
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM sessions")) return { rows: [{ id: sessionId, user_id: userId }] };
        if (sql.includes("SELECT is_super_admin")) return { rows: [{ is_super_admin: true }] };
        return { rows: [] };
      }),
      connect: vi.fn().mockResolvedValue(client),
    } as unknown as Parameters<typeof buildApp>[0]["db"];
    const appConfig = { ...testConfig, CORS_ORIGIN: "https://*.example.test" };
    const app = await buildApp(
      { db, valkey: createMemoryValkeyClient(), config: appConfig },
      { logger: false },
    );

    try {
      const token = await signAccessToken({ userId, sessionId }, testConfig.JWT_ACCESS_SECRET);
      const create = (name: string) =>
        app.inject({
          method: "POST",
          url: "/api/v1/workspaces",
          headers: { authorization: `Bearer ${token}`, origin: "https://chat.example.test" },
          payload: { name },
        });
      const namedWorkspace = await create("!!! Core!!!");
      const fallbackWorkspace = await create("!!!");

      expect(namedWorkspace.statusCode, JSON.stringify(namedWorkspace.json())).toBe(201);
      expect(namedWorkspace.json().workspace.slug).toMatch(/^core-[0-9a-f]{8}$/);
      expect(fallbackWorkspace.statusCode).toBe(201);
      expect(fallbackWorkspace.json().workspace.slug).toMatch(/^workspace-[0-9a-f]{8}$/);
    } finally {
      await app.close();
    }
  });

  it("supports NX in createMemoryValkeyClient.set for 1/min cooldowns", async () => {
    const valkey = createMemoryValkeyClient();
    const first = await valkey.set!("gcal:ondemand:user-1", "1", "EX", 60, "NX");
    const second = await valkey.set!("gcal:ondemand:user-1", "1", "EX", 60, "NX");
    expect(first).toBe("OK");
    expect(second).toBeNull();
  });

  it("matches glob patterns without backtracking on repeated wildcards", async () => {
    const valkey = createMemoryValkeyClient();
    await valkey.set!("a".repeat(1000), "1");
    await valkey.set!("cache:item.1", "2");

    expect(await valkey.keys!(`${"a*".repeat(32)}b`)).toEqual([]);
    expect(await valkey.keys!("cache:item.?")).toEqual(["cache:item.1"]);
  });

  it("publishes pattern subscriptions and matches sorted-set keys", async () => {
    const valkey = createMemoryValkeyClient();
    const subscriber = valkey.duplicate();
    const messages: string[] = [];
    subscriber.on("pmessage", (_pattern, channel, message) => messages.push(`${channel}:${message}`));
    await subscriber.psubscribe("workspace:*:events");
    await valkey.publish!("workspace:one:events", "changed");
    await valkey.publish!("workspace:one:other", "ignored");
    await valkey.zadd!("presence:workspace:one", 1, "user-one");

    expect(messages).toEqual(["workspace:one:events:changed"]);
    expect(await valkey.keys!("presence:workspace:*")).toEqual(["presence:workspace:one"]);
    await subscriber.quit();
  });

  it("strips punctuation from valid Google Drive URLs before canonicalizing", () => {
    const [target] = extractGoogleDriveTargets(
      "See https://drive.google.com/file/d/12345678/view...",
    );
    expect(target).toMatchObject({
      canonicalUrl: "https://drive.google.com/file/d/12345678/view",
      fileId: "12345678",
    });
  });

  it("parses a Sentry DSN with surrounding path slashes and sends to the normalized store endpoint", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const reporter = createErrorReporter({
      dsn: "https://public-key@example.test/42///",
      fetchImpl,
    });

    expect(reporter.enabled).toBe(true);
    await reporter.captureException(new Error("sample failure"));
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.test/api/42/store/",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("normalizes trailing slashes on the web origin before redirecting from Google OAuth errors", async () => {
    const redirect = vi.fn();
    const deps = {
      config: { WEB_ORIGIN: "https://chat.example.test///" },
    } as Parameters<typeof handleUserGoogleCalendarCallback>[2];

    await handleUserGoogleCalendarCallback(
      { query: { error: "access_denied" } } as unknown as FastifyRequest,
      { redirect } as unknown as FastifyReply,
      deps,
    );

    expect(redirect).toHaveBeenCalledWith(
      "https://chat.example.test/settings?tab=integrations&google=error",
    );
  });

  it("extracts Drive OpenGraph metadata after malformed meta tags", async () => {
    const target = {
      canonicalUrl: "https://docs.google.com/document/d/12345678/edit",
      fileId: "12345678",
      kind: "gdrive_doc" as const,
      defaultMimeType: "application/vnd.google-apps.document",
      humanKindLabel: "Google Docs",
    };
    const html =
      "<meta".repeat(5000) +
      '<meta content="Roadmap - Google Docs" property="og:title"><meta property="og:image" content="https://lh3.googleusercontent.com/preview">';

    const result = await fetchGoogleDriveMetadata(target, {
      fetchImpl: async () => new Response(html, { status: 200 }),
    });

    expect(result.title).toBe("Roadmap");
    expect(result.thumbnailLink).toBe("https://lh3.googleusercontent.com/preview");
  });

  it("rejects a Drive preview page that exposes neither OpenGraph nor HTML title", async () => {
    const target = {
      canonicalUrl: "https://docs.google.com/document/d/12345678/edit",
      fileId: "12345678",
      kind: "gdrive_doc" as const,
      defaultMimeType: "application/vnd.google-apps.document",
      humanKindLabel: "Google Docs",
    };
    await expect(
      fetchGoogleDriveMetadata(target, {
        fetchImpl: async () => new Response("<html><body>Private document</body></html>", { status: 200 }),
      }),
    ).rejects.toThrow("Google Drive page did not expose an accessible title");
  });

  it("handles long punctuation runs while normalizing names and extracting URLs", () => {
    const punctuationRun = ".".repeat(20_000);
    const url = `https://example.com/a${punctuationRun}z`;

    expect(extractGenericUrls(url)).toEqual([url]);
    expect(normalizeChannelName(`${"-".repeat(20_000)}team${"-".repeat(20_000)}`)).toBe("team");
  });

  it("keeps localhost dev cookies non-Secure even if COOKIE_CROSS_DOMAIN=true, while production stays Secure", () => {
    expect(
      buildRefreshCookieOptions({ NODE_ENV: "development", COOKIE_CROSS_DOMAIN: true }),
    ).toEqual({
      httpOnly: true,
      sameSite: "strict",
      secure: false,
      path: "/api/v1/auth",
    });

    expect(
      buildRefreshCookieOptions({ NODE_ENV: "production", COOKIE_CROSS_DOMAIN: true }),
    ).toEqual({
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/api/v1/auth",
    });

    expect(
      buildRefreshCookieOptions({ NODE_ENV: "production", COOKIE_CROSS_DOMAIN: false }),
    ).toEqual({
      httpOnly: true,
      sameSite: "strict",
      secure: true,
      path: "/api/v1/auth",
    });
  });

  it("sets Cache-Control: private, no-store on /api/v1/ responses", async () => {
    const app = await buildApp(
      {
        db: { query: async () => ({ rows: [], rowCount: 0 }) },
        valkey: createMemoryValkeyClient(),
        config: testConfig,
      },
      { logger: false },
    );
    try {
      const res = await app.inject({ method: "GET", url: "/api/v1/workspaces" });
      expect(res.statusCode).toBe(401);
      expect(res.headers["cache-control"]).toBe("private, no-store");
    } finally {
      await app.close();
    }
  });

  it("ignores forged x-forwarded-for when ORIGIN_SECRET does not match, and honors it when matching", () => {
    const req = {
      headers: {
        "x-forwarded-for": "198.51.100.42",
        "x-origin-secret": "wrong-secret",
      },
      socket: { remoteAddress: "203.0.113.10" },
      ip: "203.0.113.10",
    } as unknown as FastifyRequest;

    expect(extractClientIp(req, true, "real-secret-123")).toBe("203.0.113.10");

    const trustedReq = {
      headers: {
        "x-forwarded-for": "198.51.100.42",
        "x-origin-secret": "real-secret-123",
      },
      socket: { remoteAddress: "203.0.113.10" },
      ip: "203.0.113.10",
    } as unknown as FastifyRequest;

    expect(extractClientIp(trustedReq, true, "real-secret-123")).toBe("198.51.100.42");
  });
});
