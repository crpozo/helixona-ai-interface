import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { CircuitBreaker, DEFAULT_CATALOG, FakeProvider, ModelRouter, noopLogger } from "@helixona/core";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { DevIdentityProvider } from "../src/auth/dev.js";
import { SessionService } from "../src/auth/session.js";
import { memoryRepos, MemoryUserDirectory } from "../src/repos/memory.js";
import { MemoryAttachmentStore } from "../src/attachments/store.js";
import type { DirectoryUser } from "../src/repos/types.js";
import { MemoryFeedbackSender, formatBugReport } from "../src/feedback.js";
import { PDFDocument } from "pdf-lib";
import type { Deps } from "../src/deps.js";
import type { IdentityProvider } from "../src/auth/cognito.js";
import { PasswordAuthError, type PasswordAuth } from "../src/auth/password.js";

const H = { "x-requested-with": "helixona", "content-type": "application/json" };

function parseSse(body: string): { event: string; data: Record<string, unknown> }[] {
  return body.split("\n\n").filter((b) => b.startsWith("event:")).map((block) => {
    const event = block.match(/^event: (.+)$/m)![1]!;
    const data = JSON.parse(block.match(/^data: (.+)$/m)![1]!);
    return { event, data };
  });
}

async function makeApp(extraEnv: Record<string, string> = {}, identity?: IdentityProvider, passwordAuth: PasswordAuth | null = null, directorySeed: DirectoryUser[] = []) {
  // The training gate is covered by its own tests; everything else runs with it off.
  const config = loadConfig({ NODE_ENV: "test", AUTH_MODE: "dev", STORE_MODE: "memory", LLM_MODE: "fake", SESSION_SECRET: "test-secret-test-secret", DAILY_QUOTA_USD: "1", WEB_DIST: "/nonexistent", TRAINING_REQUIRED: "false", AUTO_TITLE: "false", ...extraEnv });
  const repos = memoryRepos();
  const provider = new FakeProvider({ refusalFallbacks: Object.fromEntries(DEFAULT_CATALOG.models.map((m) => [m.modelId, m.refusalFallbacks])), delayMs: 0 });
  const deps: Deps = {
    config, log: noopLogger, catalog: DEFAULT_CATALOG, repos,
    sessions: new SessionService({ repo: repos.sessions, secret: config.SESSION_SECRET!, idleSeconds: config.SESSION_IDLE_SECONDS, absoluteSeconds: config.SESSION_ABSOLUTE_SECONDS }),
    identity: identity ?? new DevIdentityProvider(), directory: new MemoryUserDirectory(directorySeed), provider,
    router: new ModelRouter({ catalog: DEFAULT_CATALOG, provider, breaker: new CircuitBreaker(), firstEventTimeoutMs: 300 }),
    systemPrompt: { text: "prompt de sistema de prueba", version: "v1" },
    attachments: new MemoryAttachmentStore(),
    passwordAuth,
    feedback: new MemoryFeedbackSender(),
  };
  const app = await buildApp(deps);
  return { app, repos, deps };
}

async function login(app: FastifyInstance, username = "ana", role = "staff") {
  const r = await app.inject({ method: "POST", url: "/api/auth/dev-login", headers: H, payload: { username, role } });
  expect(r.statusCode).toBe(200);
  const cookie = r.cookies.find((c) => c.name === "hx_session")!;
  return { cookie: `hx_session=${cookie.value}` };
}

describe("API", () => {
  let app: FastifyInstance; let repos: ReturnType<typeof memoryRepos>; let deps: Deps;
  beforeAll(async () => { ({ app, repos, deps } = await makeApp()); });
  afterAll(async () => { await app.close(); });

  it("health y cabeceras de seguridad", async () => {
    const r = await app.inject({ method: "GET", url: "/api/health" });
    expect(r.json()).toMatchObject({ ok: true });
    expect(r.headers["content-security-policy"]).toContain("img-src 'self' data:");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["x-frame-options"]).toBe("DENY");
  });

  it("sin sesión → 401; mutación sin cabecera CSRF → 403", async () => {
    expect((await app.inject({ method: "GET", url: "/api/me" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/conversations", payload: { modelAlias: "opus" } })).statusCode).toBe(403);
  });

  it("login dev, /me con catálogo, cookie httpOnly", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/dev-login", headers: H, payload: { username: "ana" } });
    const c = r.cookies.find((x) => x.name === "hx_session")!;
    expect(c.httpOnly).toBe(true); expect(c.sameSite).toBe("Lax");
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: `hx_session=${c.value}` } });
    expect(me.statusCode).toBe(200);
    const body = me.json();
    expect(body.user.roles).toEqual(["staff"]);
    expect(body.catalog.models.filter((m: { available: boolean }) => m.available).map((m: { alias: string }) => m.alias)).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(body.catalog.models.find((m: { modelId: string }) => m.modelId === "anthropic.claude-opus-5")).toMatchObject({ label: "Opus 5", available: false });
    expect(body.catalog.defaultAlias).toBe("opus");
  });

  it("cookie manipulada no abre sesión", async () => {
    const { cookie } = await login(app);
    const tampered = cookie.replace(/.$/, (ch) => (ch === "a" ? "b" : "a"));
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: tampered } })).statusCode).toBe(401);
  });

  it("flujo completo: crear conversación con Fable, turno SSE, historial persistido, aislamiento por usuario", async () => {
    const { cookie } = await login(app, "ana");
    const created = await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "fable" } });
    expect(created.statusCode).toBe(201);
    const conv = created.json();
    expect(conv.modelId).toBe("anthropic.claude-fable-5-2");
    expect(conv.title).toMatch(/^Conversation /);

    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "Hola, redacta una carta" } });
    expect(turn.statusCode).toBe(200);
    expect(turn.headers["content-type"]).toContain("text/event-stream");
    const events = parseSse(turn.body);
    expect(events[0]!.event).toBe("message_start");
    expect(events.some((e) => e.event === "text_delta")).toBe(true);
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(done.data["model"]).toBe("anthropic.claude-fable-5-2");
    expect((done.data["usage"] as { estimatedUsd: number }).estimatedUsd).toBeGreaterThan(0);

    const detail = await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie } });
    expect(detail.json().messages).toHaveLength(2);
    expect(detail.json().messages[1].role).toBe("assistant");
    expect(detail.json().conversation.messageCount).toBe(2);

    const other = await login(app, "bruno");
    expect((await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie: other.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/conversations", headers: { cookie: other.cookie } })).json().items).toHaveLength(0);

    const audit = repos.audit.events.filter((e) => e.action === "turn");
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain("redacta una carta");
  });

  it("a conversation started on an earlier model moves to the newest model of its alias", async () => {
    const { cookie } = await login(app, "olga");
    const me = (await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json();
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "sonnet" } })).json();
    expect(conv.modelId).toBe("anthropic.claude-sonnet-5-6");
    // As stored before Sonnet 5.6: the page already shows the newest model for it.
    await repos.conversations.update(me.user.id, conv.id, { modelId: "anthropic.claude-sonnet-5" });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie } })).json().conversation.modelId).toBe("anthropic.claude-sonnet-5-6");
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "Short letter" } });
    const events = parseSse(turn.body);
    expect(events[0]).toMatchObject({ event: "message_start", data: { model: "anthropic.claude-sonnet-5-6" } });
    expect(events.at(-1)).toMatchObject({ event: "done", data: { model: "anthropic.claude-sonnet-5-6", fallbackReason: null } });
    expect((await repos.conversations.get(me.user.id, conv.id))!.modelId).toBe("anthropic.claude-sonnet-5-6");
  });

  it("rechazo del clasificador: Fable → Opus 5 y la conversación queda fijada", async () => {
    const { cookie } = await login(app, "carla");
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "fable" } })).json();
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "/refuse pregunta clínica" } });
    const events = parseSse(turn.body);
    expect(events.some((e) => e.event === "fallback")).toBe(true);
    expect(events.at(-1)!.data["model"]).toBe("anthropic.claude-opus-5-6");
    const detail = (await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie } })).json();
    expect(detail.conversation.pinnedModel).toBe("anthropic.claude-opus-5-6");
    expect(detail.conversation.pinReason).toBe("refusal");
  });

  it("toda la cadena rechaza: evento refused y no se persiste el turno", async () => {
    const { cookie } = await login(app, "dario");
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "sonnet" } })).json();
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "/refuse-all x" } });
    const events = parseSse(turn.body);
    expect(events.at(-1)).toEqual({ event: "refused", data: { category: "bio" } });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie } })).json().messages).toHaveLength(0);
  });

  it("cuota diaria: al agotarse devuelve error quota_exceeded como evento", async () => {
    const { cookie } = await login(app, "elena");
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "opus" } })).json();
    await repos.usage.add("dev-elena", new Date().toISOString().slice(0, 10), "anthropic.claude-opus-5-6", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedUsd: 5 });
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "hola" } });
    const events = parseSse(turn.body);
    expect(events[0]!.event).toBe("error");
    expect(events[0]!.data["code"]).toBe("quota_exceeded");
  });

  it("modelo no permitido o desconocido → 400", async () => {
    const { cookie } = await login(app, "fer");
    expect((await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "gpt" } })).statusCode).toBe(400);
  });

  it("borrar conversación elimina mensajes; logout invalida la sesión", async () => {
    const { cookie } = await login(app, "gus");
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "opus" } })).json();
    await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie }, payload: { text: "hola" } });
    expect((await app.inject({ method: "DELETE", url: `/api/conversations/${conv.id}`, headers: { ...H, cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie } })).statusCode).toBe(404);
    expect(await repos.messages.list(conv.id)).toHaveLength(0);
    const out = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { ...H, cookie } });
    expect(out.json().logoutUrl).toBe("/login");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode).toBe(401);
  });

  it("admin: staff no accede; admin crea y deshabilita usuarios (revoca sesiones)", async () => {
    const staff = await login(app, "hugo");
    expect((await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie: staff.cookie } })).statusCode).toBe(403);
    const adm = await login(app, "irene", "admin");
    const created = await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: adm.cookie }, payload: { email: "nuevo@clinica.test", name: "Nuevo", role: "staff" } });
    expect(created.statusCode).toBe(201);
    // The same person again, typed with capitals: said plainly, with the name the account is under.
    const again = await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: adm.cookie }, payload: { email: "Nuevo@Clinica.test", name: "Otra", role: "staff" } });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatchObject({ code: "already_exists", message: expect.stringContaining("under the name Nuevo") });
    // A directory failure is reported by its code, not as an internal error.
    const directory = deps.directory;
    const realCreate = directory.create.bind(directory);
    directory.create = async () => { throw Object.assign(new Error("secret detail"), { name: "LimitExceededException" }); };
    const limited = await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: adm.cookie }, payload: { email: "otro@clinica.test", name: "Otro", role: "staff" } });
    directory.create = realCreate;
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("directory_busy");
    expect(JSON.stringify(limited.json())).not.toContain("secret detail");
    const dis = await app.inject({ method: "POST", url: `/api/admin/users/dev-hugo/disable`, headers: { ...H, cookie: adm.cookie } });
    expect(dis.json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: staff.cookie } })).statusCode).toBe(401);
    const audit = await app.inject({ method: "GET", url: "/api/admin/audit", headers: { cookie: adm.cookie } });
    expect(audit.json().items.some((e: { action: string }) => e.action === "admin_user_disable")).toBe(true);
  });

  it("modo dev bloqueado en producción", () => {
    expect(() => loadConfig({ NODE_ENV: "production", AUTH_MODE: "dev", STORE_MODE: "dynamo", LLM_MODE: "bedrock", APP_BASE_URL: "https://x.y", SESSION_SECRET: "1234567890123456", AWS_REGION: "us-east-1", TABLE_CONVERSATIONS: "a", TABLE_MESSAGES: "b", TABLE_SESSIONS: "c", TABLE_AUDIT: "d", TABLE_USAGE: "e" })).toThrow(/AUTH_MODE=dev/);
  });
});

describe("Cognito login flow (signed OIDC cookie)", () => {
  const COGNITO_ENV = { AUTH_MODE: "cognito", COGNITO_REGION: "us-east-1", COGNITO_USER_POOL_ID: "us-east-1_test", COGNITO_CLIENT_ID: "client", COGNITO_CLIENT_SECRET: "secret", COGNITO_DOMAIN: "https://example.auth.us-east-1.amazoncognito.com" };
  const identity: IdentityProvider = {
    beginLogin: () => ({ url: "https://example.auth.us-east-1.amazoncognito.com/oauth2/authorize?state=abc", pending: { state: "abc", verifier: "v", exp: Date.now() + 60_000 } }),
    completeLogin: async () => ({ id: "u1", email: "u1@example.test", name: "U1", roles: ["staff"], refreshToken: null }),
    revoke: async () => {},
    logoutUrl: () => "https://example.auth.us-east-1.amazoncognito.com/logout",
  };

  it("GET /api/auth/login redirects to Cognito and sets a signed hx_oidc cookie", async () => {
    const { app } = await makeApp(COGNITO_ENV, identity);
    const r = await app.inject({ method: "GET", url: "/api/auth/login" });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toContain("/oauth2/authorize");
    const oidc = r.cookies.find((c) => c.name === "hx_oidc");
    expect(oidc).toBeDefined();
    expect(oidc!.value).toContain("."); // signed value: payload.signature
    // Callback with a mismatched state must be rejected (exercises unsignCookie), not 500.
    const cb = await app.inject({ method: "GET", url: "/api/auth/callback?code=x&state=wrong", headers: { cookie: `hx_oidc=${oidc!.value}` } });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe("/login?error=state");
    // Matching state completes the login and creates a session.
    const ok = await app.inject({ method: "GET", url: "/api/auth/callback?code=x&state=abc", headers: { cookie: `hx_oidc=${oidc!.value}` } });
    expect(ok.statusCode).toBe(302);
    expect(ok.headers.location).toBe("/");
    expect(ok.cookies.find((c) => c.name === "hx_session")).toBeDefined();
    await app.close();
  });
});

describe("Admin: roles", () => {
  it("an admin can change a user's role; not their own; staff cannot", async () => {
    const { app } = await makeApp();
    const adm = await login(app, "root", "admin");
    const created = await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: adm.cookie }, payload: { email: "luz@example.test", name: "Luz", role: "staff" } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const r = await app.inject({ method: "POST", url: `/api/admin/users/${id}/role`, headers: { ...H, cookie: adm.cookie }, payload: { role: "admin" } });
    expect(r.json()).toEqual({ ok: true });
    const list = await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie: adm.cookie } });
    expect(list.json().items.find((u: { id: string }) => u.id === id).role).toBe("admin");
    const self = await app.inject({ method: "POST", url: "/api/admin/users/dev-root/role", headers: { ...H, cookie: adm.cookie }, payload: { role: "staff" } });
    expect(self.statusCode).toBe(400);
    const staff = await login(app, "pepe", "staff");
    const reset = await app.inject({ method: "POST", url: `/api/admin/users/${id}/mfa/reset`, headers: { ...H, cookie: adm.cookie } });
    expect(reset.json()).toEqual({ ok: true });
    const resetDenied = await app.inject({ method: "POST", url: `/api/admin/users/${id}/mfa/reset`, headers: { ...H, cookie: staff.cookie } });
    expect(resetDenied.statusCode).toBe(403);
    const denied = await app.inject({ method: "POST", url: `/api/admin/users/${id}/role`, headers: { ...H, cookie: staff.cookie }, payload: { role: "staff" } });
    expect(denied.statusCode).toBe(403);
    await app.close();
  });
});

describe("Attachments", () => {
  it("presigns an upload, accepts the bytes and attaches the PDF to the turn", async () => {
    const { app } = await makeApp();
    const s = await login(app, "ana");
    const created = await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: s.cookie }, payload: { modelAlias: "opus" } });
    const convId = created.json().id as string;
    const pdf = await PDFDocument.create();
    pdf.addPage(); pdf.addPage();
    const bytes = Buffer.from(await pdf.save());

    const att = await app.inject({ method: "POST", url: `/api/conversations/${convId}/attachments`, headers: { ...H, cookie: s.cookie }, payload: { name: "EOB March.pdf", size: bytes.length, contentType: "application/pdf" } });
    expect(att.statusCode).toBe(201);
    const a = att.json();
    expect(a.upload.url).toMatch(/^\/api\/dev\/upload\//);
    const up = await app.inject({ method: "PUT", url: a.upload.url, headers: { "content-type": "application/pdf", "x-requested-with": "helixona" }, payload: bytes });
    expect(up.statusCode).toBe(200);

    const r = await app.inject({ method: "POST", url: `/api/conversations/${convId}/messages`, headers: { ...H, cookie: s.cookie }, payload: { text: "Summarize this EOB", attachments: [{ id: a.id, name: a.name }] } });
    expect(r.statusCode).toBe(200);
    expect(parseSse(r.body).some((e) => e.event === "done")).toBe(true);
    const conv = await app.inject({ method: "GET", url: `/api/conversations/${convId}`, headers: { cookie: s.cookie } });
    const user = conv.json().messages.find((m: { role: string }) => m.role === "user");
    expect(user.attachments).toEqual([expect.objectContaining({ id: a.id, name: "EOB March.pdf", contentType: "application/pdf", pages: 2, size: bytes.length })]);

    // A follow-up turn re-sends the document from storage (no error) and an unknown attachment is rejected.
    const again = await app.inject({ method: "POST", url: `/api/conversations/${convId}/messages`, headers: { ...H, cookie: s.cookie }, payload: { text: "And the total?" } });
    expect(parseSse(again.body).some((e) => e.event === "done")).toBe(true);
    const bad = await app.inject({ method: "POST", url: `/api/conversations/${convId}/messages`, headers: { ...H, cookie: s.cookie }, payload: { text: "x", attachments: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", name: "missing.pdf" }] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("attachment_missing");
    const unsupported = await app.inject({ method: "POST", url: `/api/conversations/${convId}/attachments`, headers: { ...H, cookie: s.cookie }, payload: { name: "virus.exe", size: 10, contentType: "application/octet-stream" } });
    expect(unsupported.json().error.code).toBe("unsupported_type");
    await app.close();
  });

  it("a screenshot travels with the message and reaches the model as an image", async () => {
    const { app } = await makeApp();
    const s = await login(app, "ana");
    const convId = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: s.cookie }, payload: { modelAlias: "opus" } })).json().id as string;
    // A 1×1 PNG.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const att = await app.inject({ method: "POST", url: `/api/conversations/${convId}/attachments`, headers: { ...H, cookie: s.cookie }, payload: { name: "Screenshot 2026-10-30.png", size: png.length, contentType: "image/png" } });
    expect(att.statusCode).toBe(201);
    const a = att.json();
    expect((await app.inject({ method: "PUT", url: a.upload.url, headers: { "content-type": "image/png", "x-requested-with": "helixona" }, payload: png })).statusCode).toBe(200);
    const r = await app.inject({ method: "POST", url: `/api/conversations/${convId}/messages`, headers: { ...H, cookie: s.cookie }, payload: { text: "What does this error mean?", attachments: [{ id: a.id, name: a.name }] } });
    expect(r.statusCode).toBe(200);
    const events = parseSse(r.body);
    expect(events.some((e) => e.event === "done")).toBe(true);
    const conv = await app.inject({ method: "GET", url: `/api/conversations/${convId}`, headers: { cookie: s.cookie } });
    const msgs = conv.json().messages;
    expect(msgs.find((m: { role: string }) => m.role === "user").attachments).toEqual([expect.objectContaining({ id: a.id, contentType: "image/png", size: png.length })]);
    expect(JSON.stringify(msgs.find((m: { role: string }) => m.role === "assistant").content)).toContain("I can see 1 image in your message.");
    // Too large for the model (5 MB per image) and not a project file.
    const big = await app.inject({ method: "POST", url: `/api/conversations/${convId}/attachments`, headers: { ...H, cookie: s.cookie }, payload: { name: "photo.jpg", size: 6 * 1048576, contentType: "image/jpeg" } });
    expect(big.json().error.code).toBe("file_too_large");
    await app.close();
  });
});

describe("Password sign-in (in-app)", () => {
  const COGNITO_ENV = { AUTH_MODE: "cognito", COGNITO_REGION: "us-east-1", COGNITO_USER_POOL_ID: "us-east-1_test", COGNITO_CLIENT_ID: "client", COGNITO_CLIENT_SECRET: "secret", COGNITO_DOMAIN: "https://example.auth.us-east-1.amazoncognito.com" };
  const identity: IdentityProvider = {
    beginLogin: () => ({ url: "https://example.test/authorize", pending: { state: "s", verifier: "v", exp: Date.now() + 60_000 } }),
    completeLogin: async () => ({ id: "u1", email: "u1@example.test", name: "U1", roles: ["staff"], refreshToken: null }),
    revoke: async () => {},
    logoutUrl: () => "https://example.test/logout",
  };
  const stub: PasswordAuth = {
    signIn: async (email, password) => {
      if (email === "temp@example.test") return { kind: "challenge", challenge: "NEW_PASSWORD_REQUIRED", session: "sess-1" };
      if (email === "mfa@example.test") return { kind: "challenge", challenge: "MFA", session: "sess-2" };
      if (email === "new@example.test") return { kind: "challenge", challenge: "MFA_SETUP", session: "sess-3", secret: "JBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/Helixona%20Assistant:new%40example.test?secret=JBSWY3DPEHPK3PXP&issuer=Helixona%20Assistant" };
      if (password !== "Correct-Horse-1!") throw new PasswordAuthError("invalid_credentials", 401, "Incorrect email or password.");
      return { kind: "ok", identity: { id: "u-pw", email, name: "Pat", roles: ["staff", "admin"], refreshToken: "rt" } };
    },
    respond: async (email, session, challenge, answer) => {
      if (challenge === "MFA" && answer.code === "123456" && session === "sess-2") return { kind: "ok", identity: { id: "u-mfa", email, name: "M", roles: ["staff"], refreshToken: null } };
      if (challenge === "NEW_PASSWORD_REQUIRED" && session === "sess-1") return { kind: "ok", identity: { id: "u-temp", email, name: "T", roles: ["staff"], refreshToken: null } };
      if (challenge === "MFA_SETUP" && answer.code === "654321" && session === "sess-3") return { kind: "ok", identity: { id: "u-new", email, name: "N", roles: ["staff"], refreshToken: null } };
      throw new PasswordAuthError("invalid_code", 400, "The code is incorrect or has expired.");
    },
    forgotPassword: async () => {},
    resetPassword: async () => {},
  };

  it("signs in with email and password and creates a session; wrong password → 401 without the unauthorized hook", async () => {
    const { app } = await makeApp(COGNITO_ENV, identity, stub);
    const bad = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "pat@example.test", password: "nope" } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe("invalid_credentials");
    const ok = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "Pat@Example.test", password: "Correct-Horse-1!" } });
    expect(ok.statusCode).toBe(200);
    const cookie = ok.cookies.find((c) => c.name === "hx_session")!;
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: `hx_session=${cookie.value}` } });
    expect(me.json().user).toMatchObject({ id: "u-pw", email: "pat@example.test", roles: ["staff", "admin"] });
    await app.close();
  });

  it("handles the temporary-password and authenticator challenges", async () => {
    const { app } = await makeApp(COGNITO_ENV, identity, stub);
    const temp = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "temp@example.test", password: "Temp-Pass-123!" } });
    expect(temp.json()).toEqual({ challenge: "NEW_PASSWORD_REQUIRED", session: "sess-1" });
    const set = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "temp@example.test", session: "sess-1", challenge: "NEW_PASSWORD_REQUIRED", newPassword: "Brand-New-Pass-9!" } });
    expect(set.json()).toEqual({ ok: true });
    const mfa = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "mfa@example.test", password: "x" } });
    expect(mfa.json()).toEqual({ challenge: "MFA", session: "sess-2" });
    const wrong = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "mfa@example.test", session: "sess-2", challenge: "MFA", code: "000000" } });
    expect(wrong.statusCode).toBe(400);
    const right = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "mfa@example.test", session: "sess-2", challenge: "MFA", code: "123456" } });
    expect(right.json()).toEqual({ ok: true });
    expect(right.cookies.some((c) => c.name === "hx_session")).toBe(true);
    const forgot = await app.inject({ method: "POST", url: "/api/auth/password/forgot", headers: H, payload: { email: "anyone@example.test" } });
    expect(forgot.json()).toEqual({ ok: true });
    await app.close();
  });

  it("enrolls an authenticator when the pool requires MFA and the user has none (MFA_SETUP)", async () => {
    const { app } = await makeApp(COGNITO_ENV, identity, stub);
    const first = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "new@example.test", password: "x" } });
    expect(first.json()).toEqual({ challenge: "MFA_SETUP", session: "sess-3", secret: "JBSWY3DPEHPK3PXP", otpauthUrl: expect.stringMatching(/^otpauth:\/\/totp\//) });
    const missing = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "new@example.test", session: "sess-3", challenge: "MFA_SETUP" } });
    expect(missing.statusCode).toBe(400);
    const wrong = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "new@example.test", session: "sess-3", challenge: "MFA_SETUP", code: "111111" } });
    expect(wrong.json().error.code).toBe("invalid_code");
    const done = await app.inject({ method: "POST", url: "/api/auth/password/challenge", headers: H, payload: { email: "new@example.test", session: "sess-3", challenge: "MFA_SETUP", code: "654321" } });
    expect(done.json()).toEqual({ ok: true });
    expect(done.cookies.some((c) => c.name === "hx_session")).toBe(true);
    await app.close();
  });

  it("is not available in dev mode", async () => {
    const { app } = await makeApp();
    const r = await app.inject({ method: "POST", url: "/api/auth/password/signin", headers: H, payload: { email: "a@b.test", password: "x" } });
    expect(r.statusCode).toBe(404);
    await app.close();
  });
});

describe("Projects and model switching", () => {
  it("a new conversation is titled by the topic of its first message, without the date title; a renamed one is left alone", async () => {
    const { app, repos } = await makeApp({ AUTO_TITLE: "true" });
    const ana = await login(app, "ana");
    const c = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet" } })).json();
    expect(c.title).toMatch(/^Conversation /);
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${c.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "Dental EOB out-of-pocket costs for a crown" } });
    const done = parseSse(turn.body).find((e) => e.event === "done")!;
    expect(done.data.title).toBe("Dental EOB out-of-pocket costs");
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c.id}`, headers: { cookie: ana.cookie } })).json().conversation.title).toBe("Dental EOB out-of-pocket costs");
    // A second message does not retitle; a title the person set is never replaced.
    const c2 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet" } })).json();
    await app.inject({ method: "PATCH", url: `/api/conversations/${c2.id}`, headers: { ...H, cookie: ana.cookie }, payload: { title: "My own name" } });
    await app.inject({ method: "POST", url: `/api/conversations/${c2.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "Anything at all here" } });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c2.id}`, headers: { cookie: ana.cookie } })).json().conversation.title).toBe("My own name");
    // An older chat that still has the date title (made before titles existed) is titled when the list is read.
    const c3 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet" } })).json();
    await repos.messages.append({ id: "01OLDMESSAGEOLDMESSAGEOLDM", conversationId: c3.id, seq: 1, role: "user", content: [{ type: "text", text: "Prior authorization for an MRI scan" }], model: null, fallbackReason: null, stopReason: null, usage: null, createdAt: new Date().toISOString() }, 86400);
    await repos.conversations.update("dev-ana", c3.id, { messageCount: 1 });
    await app.inject({ method: "GET", url: "/api/conversations", headers: { cookie: ana.cookie } });
    await expect.poll(async () => (await app.inject({ method: "GET", url: `/api/conversations/${c3.id}`, headers: { cookie: ana.cookie } })).json().conversation.title, { timeout: 3_000 }).toBe("Prior authorization for an");
    await app.close();
  });

  it("a clinic project is visible to everyone, a private one only to its owner; only owner/admin edit; its chats are everyone's", async () => {
    const { app, repos } = await makeApp();
    const listFor = async (a: FastifyInstance, cookie: string) => (await a.inject({ method: "GET", url: "/api/conversations", headers: { cookie } })).json().items as { id: string }[];
    const ana = await login(app, "ana", "staff");
    const luis = await login(app, "luis", "staff");
    const adm = await login(app, "root", "admin");
    const shared = await app.inject({ method: "POST", url: "/api/projects", headers: { ...H, cookie: ana.cookie }, payload: { name: "Insurance appeals", instructions: "Always cite the EOB line items.", visibility: "clinic" } });
    expect(shared.statusCode).toBe(201);
    const priv = await app.inject({ method: "POST", url: "/api/projects", headers: { ...H, cookie: ana.cookie }, payload: { name: "My drafts" } });
    expect(priv.json().visibility).toBe("private");
    const seenByLuis = (await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: luis.cookie } })).json().items as { id: string; canEdit: boolean }[];
    expect(seenByLuis.map((p) => p.id)).toEqual([shared.json().id]);
    expect(seenByLuis[0]!.canEdit).toBe(false);
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${shared.json().id}`, headers: { ...H, cookie: luis.cookie }, payload: { name: "Hijack" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${shared.json().id}`, headers: { ...H, cookie: adm.cookie }, payload: { description: "Appeals for denied claims" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/projects/${priv.json().id}`, headers: { cookie: luis.cookie } })).statusCode).toBe(404);
    // A clinic project's conversations are the clinic's: Luis sees Ana's, and can open it.
    const c1 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet", projectId: shared.json().id } })).json();
    expect((await listFor(app, luis.cookie)).map((x) => x.id)).toEqual([c1.id]);
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c1.id}`, headers: { cookie: luis.cookie } })).statusCode).toBe(200);
    // A conversation filed under Ana before the project was shared moves to the project the next time she lists hers.
    const stray = { ...(await repos.conversations.get(`project:${shared.json().id}`, c1.id))!, id: "01STRAYSTRAYSTRAYSTRAYSTRA", userId: "dev-ana" };
    await repos.conversations.create(stray, 86400);
    expect((await listFor(app, luis.cookie)).map((x) => x.id)).toEqual([c1.id]);
    expect((await listFor(app, ana.cookie)).map((x) => x.id).sort()).toEqual([c1.id, stray.id].sort());
    expect((await listFor(app, luis.cookie)).map((x) => x.id).sort()).toEqual([c1.id, stray.id].sort());
    await app.close();
  });

  it("conversations can live in a project, use its knowledge, and switch model mid-chat", async () => {
    const { app } = await makeApp();
    const ana = await login(app, "ana", "staff");
    const project = (await app.inject({ method: "POST", url: "/api/projects", headers: { ...H, cookie: ana.cookie }, payload: { name: "Appeals", instructions: "Be concise.", visibility: "clinic" } })).json();
    // knowledge file
    const pdf = await PDFDocument.create(); pdf.addPage();
    const bytes = Buffer.from(await pdf.save());
    const k = (await app.inject({ method: "POST", url: `/api/projects/${project.id}/knowledge`, headers: { ...H, cookie: ana.cookie }, payload: { name: "Policy.pdf", size: bytes.length, contentType: "application/pdf" } })).json();
    expect((await app.inject({ method: "PUT", url: k.upload.url, headers: { "content-type": "application/pdf", "x-requested-with": "helixona" }, payload: bytes })).statusCode).toBe(200);
    const registered = await app.inject({ method: "POST", url: `/api/projects/${project.id}/knowledge/${k.id}`, headers: { ...H, cookie: ana.cookie }, payload: { name: k.name } });
    expect(registered.json().knowledge).toEqual([expect.objectContaining({ id: k.id, name: "Policy.pdf", pages: 1 })]);
    // conversation in the project
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet", projectId: project.id } })).json();
    expect(conv.projectId).toBe(project.id);
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "Summarize the policy" } });
    expect(parseSse(turn.body).some((e) => e.event === "done")).toBe(true);
    // switch model
    const switched = await app.inject({ method: "PATCH", url: `/api/conversations/${conv.id}`, headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "opus" } });
    expect(switched.json()).toMatchObject({ modelAlias: "opus", pinnedModel: null });
    const turn2 = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "And the deductible?" } });
    const start = parseSse(turn2.body).find((e) => e.event === "message_start");
    expect(String(start?.data["model"])).toContain("opus");
    expect((await app.inject({ method: "PATCH", url: `/api/conversations/${conv.id}`, headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "gpt" } })).statusCode).toBe(400);
    // unknown project → 400
    expect((await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet", projectId: "01ARZ3NDEKTSV4RRFFQ69G5FAV" } })).statusCode).toBe(400);
    // deleting the project removes its knowledge
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${project.id}`, headers: { ...H, cookie: ana.cookie } })).statusCode).toBe(204);
    await app.close();
  });
});

describe("Workforce training", () => {
  it("grades the check server-side and records every attempt; passing completes the training with nothing to sign", async () => {
    const { app, repos } = await makeApp();
    const { cookie } = await login(app, "bea");
    const info = (await app.inject({ method: "GET", url: "/api/training", headers: { cookie } })).json();
    expect(info).toMatchObject({ total: 12, passingScore: 10, record: null });
    expect(info.modules.map((m: { id: number }) => m.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(info.questions[0].options.map((o: { letter: string }) => o.letter)).toEqual(["A", "B", "C"]);
    expect(JSON.stringify(info)).not.toContain('"answer"');
    // Wrong number of answers.
    expect((await app.inject({ method: "POST", url: "/api/training/check", headers: { ...H, cookie }, payload: { answers: ["A"] } })).statusCode).toBe(400);
    // All "A": only question 2 is right.
    const fail = (await app.inject({ method: "POST", url: "/api/training/check", headers: { ...H, cookie }, payload: { answers: Array(12).fill("a") } })).json();
    expect(fail.result).toMatchObject({ score: 1, total: 12, passed: false });
    expect(fail.result.results[0].why).toBeTruthy();
    expect(fail.result.results[1]).toEqual({ n: 2, correct: true });
    expect(fail.record).toMatchObject({ attempts: 1, lastScore: 1, bestScore: 1, passedAt: null, email: "bea@dev.local" });
    expect(fail.record.answers).toBeUndefined();
    // The right answers.
    const pass = (await app.inject({ method: "POST", url: "/api/training/check", headers: { ...H, cookie }, payload: { answers: ["B", "A", "B", "C", "B", "B", "B", "B", "B", "B", "B", "B"] } })).json();
    expect(pass.result).toMatchObject({ score: 12, passed: true });
    expect(pass.record).toMatchObject({ attempts: 2, bestScore: 12, version: "1.2" });
    expect(pass.record.passedAt).toBeTruthy();
    expect(repos.audit.events.map((e) => e.action)).toEqual(expect.arrayContaining(["training_check_failed", "training_check_passed"]));
    // The training log is for administrators.
    expect((await app.inject({ method: "GET", url: "/api/admin/training", headers: { cookie } })).statusCode).toBe(403);
    const admin = await login(app, "root", "admin");
    const log = (await app.inject({ method: "GET", url: "/api/admin/training", headers: { cookie: admin.cookie } })).json();
    const row = log.items.find((r: { id: string }) => r.id === "dev-bea");
    expect(row).toMatchObject({ email: "bea@dev.local", record: { attempts: 2, bestScore: 12 } });
    expect(row.record.passedAt).toBeTruthy();
    await app.close();
  });

  it("the in-app course grades one module at a time and completes the training once every module is done", async () => {
    const { app, repos } = await makeApp({ TRAINING_REQUIRED: "true" });
    const { cookie } = await login(app, "bea");
    expect((await app.inject({ method: "POST", url: "/api/training/modules/99", headers: { ...H, cookie }, payload: { answers: { "1": "B" } } })).statusCode).toBe(404);
    // Module 3 has two questions; answering one is not enough, and it stays locked until modules 1 and 2 are done.
    expect((await app.inject({ method: "POST", url: "/api/training/modules/3", headers: { ...H, cookie }, payload: { answers: { "3": "B" } } })).statusCode).toBe(400);
    const locked = await app.inject({ method: "POST", url: "/api/training/modules/3", headers: { ...H, cookie }, payload: { answers: { "3": "B", "4": "C" } } });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe("module_locked");
    // A wrong first try is recorded and the module stays open.
    const wrong = (await app.inject({ method: "POST", url: "/api/training/modules/1", headers: { ...H, cookie }, payload: { answers: { "1": "A" } } })).json();
    expect(wrong.result).toMatchObject({ correct: 0, total: 1, moduleComplete: false, courseComplete: false });
    expect(wrong.result.results[0]).toMatchObject({ n: 1, correct: false });
    expect(wrong.result.results[0].why).toBeTruthy();
    expect(wrong.record.moduleProgress["1"]).toMatchObject({ attempts: 1, firstTryCorrect: 0, total: 1, completedAt: null });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().training.complete).toBe(false);
    // Every module right (module 1 on the second try).
    const key: Record<string, Record<string, string>> = { 1: { "1": "B" }, 2: { "2": "A" }, 3: { "3": "B", "4": "C" }, 4: { "5": "B", "6": "B", "7": "B" }, 5: { "8": "B", "9": "B", "10": "B" }, 6: { "11": "B" }, 7: { "12": "B" } };
    let last: { result: { moduleComplete: boolean; courseComplete: boolean }; record: Record<string, unknown> & { moduleProgress: Record<string, unknown> } } | undefined;
    for (const [id, answers] of Object.entries(key)) {
      last = (await app.inject({ method: "POST", url: `/api/training/modules/${id}`, headers: { ...H, cookie }, payload: { answers } })).json();
      expect(last!.result.moduleComplete).toBe(true);
    }
    expect(last!.result.courseComplete).toBe(true);
    // The log scores the first attempts: 11 of 12. Passing is the completion; there is nothing to sign.
    expect(last!.record).toMatchObject({ bestScore: 11, lastScore: 11, source: "online", version: "1.2" });
    expect(last!.record.passedAt).toBeTruthy();
    expect(last!.record.moduleProgress["1"]).toMatchObject({ attempts: 2, firstTryCorrect: 0 });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().training.complete).toBe(true);
    expect(repos.audit.events.filter((e) => e.action === "training_module_completed")).toHaveLength(7);
    expect(repos.audit.events.map((e) => e.action)).toContain("training_check_passed");
    await app.close();
  });
});

describe("One session at a time", () => {
  it("signing in ends the account's other sessions, and the session this browser held for another account", async () => {
    const { app, repos } = await makeApp();
    const first = await login(app, "nora");
    const other = await login(app, "omar");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: first.cookie } })).statusCode).toBe(200);
    // The same account signs in somewhere else: the first session stops working, the other account is untouched.
    const second = await login(app, "nora");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: first.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: second.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: other.cookie } })).statusCode).toBe(200);
    expect(repos.audit.events.filter((e) => e.action === "login").at(-1)?.meta).toMatchObject({ sessionsReplaced: 1 });
    // A browser signed in as omar signs in as pilar: omar's session there is ended too.
    const r = await app.inject({ method: "POST", url: "/api/auth/dev-login", headers: { ...H, cookie: other.cookie }, payload: { username: "pilar", role: "staff" } });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: other.cookie } })).statusCode).toBe(401);
  });
});

describe("Invitations", () => {
  it("an administrator can email an invitation; an unknown account cannot receive one", async () => {
    const { app, repos } = await makeApp();
    const admin = await login(app, "root", "admin");
    const created = (await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: admin.cookie }, payload: { email: "new@clinic.test", name: "New Person", role: "staff" } })).json();
    expect(created.status).toBe("invited");
    expect((await app.inject({ method: "POST", url: `/api/admin/users/${created.id}/invitation/resend`, headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(200);
    expect(repos.audit.events.map((e) => e.action)).toContain("admin_user_invitation_resent");
    expect((await app.inject({ method: "POST", url: "/api/admin/users/unknown/invitation/resend", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(409);
    const staff = await login(app, "pepe");
    expect((await app.inject({ method: "POST", url: `/api/admin/users/${created.id}/invitation/resend`, headers: { ...H, cookie: staff.cookie } })).statusCode).toBe(403);
    // Deleting: not by staff, not oneself, not twice; the account leaves the list and its sessions go.
    expect((await app.inject({ method: "DELETE", url: `/api/admin/users/${created.id}`, headers: { ...H, cookie: staff.cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: "/api/admin/users/dev-root", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(400);
    const gone = await login(app, "leaving");
    expect((await app.inject({ method: "DELETE", url: "/api/admin/users/dev-leaving", headers: { ...H, cookie: admin.cookie } })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: gone.cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie: admin.cookie } })).json().items.some((u: { id: string }) => u.id === "dev-leaving")).toBe(false);
    expect((await app.inject({ method: "DELETE", url: "/api/admin/users/dev-leaving", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(404);
    expect(repos.audit.events.find((e) => e.action === "admin_user_delete")?.meta).toMatchObject({ targetUserId: "dev-leaving", sessionsRevoked: 1 });
    // A temporary password is returned once and never written to the audit log.
    const tp = await app.inject({ method: "POST", url: `/api/admin/users/${created.id}/temporary-password`, headers: { ...H, cookie: admin.cookie } });
    expect(tp.statusCode).toBe(200);
    expect(tp.json().temporaryPassword).toBe("Temp-Password-1!");
    expect(JSON.stringify(repos.audit.events)).not.toContain("Temp-Password-1!");
    expect(repos.audit.events.map((e) => e.action)).toContain("admin_user_temporary_password");
    expect((await app.inject({ method: "POST", url: "/api/admin/users/unknown/temporary-password", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/admin/users/${created.id}/temporary-password`, headers: { ...H, cookie: staff.cookie } })).statusCode).toBe(403);
    await app.close();
  });
});

describe("Training gate", () => {
  it("blocks the assistant for everyone, administrators included, until the training is complete", async () => {
    const { app } = await makeApp({ TRAINING_REQUIRED: "true" });
    const { cookie } = await login(app, "nora");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().training).toEqual({ required: true, complete: false, canSkip: true, version: "1.2" });
    const blocked = await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "sonnet" } });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("training_required");
    // Administrators are not exempt.
    const admin = await login(app, "root", "admin");
    expect((await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: admin.cookie }, payload: { modelAlias: "sonnet" } })).statusCode).toBe(403);
    // Pass the check: unlocked, with nothing to sign.
    await app.inject({ method: "POST", url: "/api/training/check", headers: { ...H, cookie }, payload: { answers: ["B", "A", "B", "C", "B", "B", "B", "B", "B", "B", "B", "B"] } });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().training.complete).toBe(true);
    const conv = await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie }, payload: { modelAlias: "sonnet" } });
    expect(conv.statusCode).toBe(201);
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.json().id}/messages`, headers: { ...H, cookie }, payload: { text: "hello" } });
    expect(turn.statusCode).toBe(200);
    expect(parseSse(turn.body).at(-1)?.event).toBe("done");
    // A paper completion recorded by an administrator unlocks a user too, and shows in the log.
    const created = (await app.inject({ method: "POST", url: "/api/admin/users", headers: { ...H, cookie: admin.cookie }, payload: { email: "paper@clinic.test", name: "Paper Person", role: "staff" } })).json();
    expect((await app.inject({ method: "POST", url: `/api/admin/training/${created.id}/paper`, headers: { ...H, cookie: admin.cookie }, payload: { completedAt: "2026-09-20", score: 9 } })).statusCode).toBe(400);
    // An impossible date and a future date are refused with a clear message, never a 500.
    for (const completedAt of ["2026-13-45", "2026-02-30", "2099-01-01"]) {
      const bad = await app.inject({ method: "POST", url: `/api/admin/training/${created.id}/paper`, headers: { ...H, cookie: admin.cookie }, payload: { completedAt, score: 12 } });
      expect(bad.statusCode, completedAt).toBe(400);
      expect(bad.json().error.code).toBe("bad_request");
    }
    const paper = await app.inject({ method: "POST", url: `/api/admin/training/${created.id}/paper`, headers: { ...H, cookie: admin.cookie }, payload: { completedAt: "2026-09-20", score: 11 } });
    expect(paper.statusCode).toBe(200);
    expect(paper.json().record).toMatchObject({ source: "paper", bestScore: 11, recordedBy: "dev-root", version: "1.2" });
    expect(paper.json().record.passedAt).toContain("2026-09-20");
    const log = (await app.inject({ method: "GET", url: "/api/admin/training", headers: { cookie: admin.cookie } })).json();
    expect(log.version).toBe("1.2");
    expect(log.items.find((r: { id: string }) => r.id === created.id).record.source).toBe("paper");
    expect((await app.inject({ method: "POST", url: `/api/admin/training/${created.id}/paper`, headers: { ...H, cookie }, payload: { completedAt: "2026-09-20", score: 11 } })).statusCode).toBe(403);
    // "Skip training, I already know this": unlocks, and the log shows it as an attestation.
    const skipper = await login(app, "sam");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: skipper.cookie } })).json().training).toMatchObject({ complete: false, canSkip: true });
    expect((await app.inject({ method: "POST", url: "/api/training/attest", headers: { ...H, cookie: skipper.cookie }, payload: { attested: false } })).statusCode).toBe(400);
    const att = await app.inject({ method: "POST", url: "/api/training/attest", headers: { ...H, cookie: skipper.cookie }, payload: { attested: true } });
    expect(att.statusCode).toBe(200);
    expect(att.json().record).toMatchObject({ source: "attested", bestScore: 0, version: "1.2" });
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: skipper.cookie } })).json().training.complete).toBe(true);
    expect((await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: skipper.cookie }, payload: { modelAlias: "sonnet" } })).statusCode).toBe(201);
    const log2 = (await app.inject({ method: "GET", url: "/api/admin/training", headers: { cookie: admin.cookie } })).json();
    expect(log2.items.find((r: { id: string }) => r.id === "dev-sam").record.source).toBe("attested");
    await app.close();
  });

  it("skipping can be turned off", async () => {
    const { app } = await makeApp({ TRAINING_REQUIRED: "true", TRAINING_ALLOW_SKIP: "false" });
    const { cookie } = await login(app, "sam");
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().training.canSkip).toBe(false);
    expect((await app.inject({ method: "POST", url: "/api/training/attest", headers: { ...H, cookie }, payload: { attested: true } })).statusCode).toBe(403);
    await app.close();
  });
});

describe("temporaryPassword", () => {
  it("meets the pool policy: 16 characters with upper, lower, digit and symbol", async () => {
    const { temporaryPassword } = await import("../src/auth/cognito.js");
    for (let i = 0; i < 50; i++) {
      const p = temporaryPassword();
      expect(p).toHaveLength(16);
      expect(p).toMatch(/[A-Z]/);
      expect(p).toMatch(/[a-z]/);
      expect(p).toMatch(/[0-9]/);
      expect(p).toMatch(/[!@#$%&*?]/);
    }
  });
});

describe("Agreements", () => {
  it("lists the BAAs publicly and lets an administrator keep the clinic's PDF copy on file for staff", async () => {
    const { app, repos } = await makeApp();
    const pub = (await app.inject({ method: "GET", url: "/api/agreements" })).json();
    expect(pub.items.map((a: { id: string }) => a.id)).toEqual(["aws-baa", "anthropic-baa"]);
    expect(pub).toMatchObject({ canDownload: false, uploads: false });
    expect(pub.items[0].file).toBeNull();
    const staff = await login(app, "ana");
    // Before any upload, signed-in staff get the vendor's document bundled with the app.
    const initial = (await app.inject({ method: "GET", url: "/api/agreements", headers: { cookie: staff.cookie } })).json();
    expect(initial.items.map((a: { file: { source: string } }) => a.file.source)).toEqual(["bundled", "bundled"]);
    const bundledDl = await app.inject({ method: "GET", url: "/api/agreements/aws-baa/file", headers: { cookie: staff.cookie } });
    expect(bundledDl.statusCode).toBe(200);
    expect(bundledDl.headers["content-type"]).toBe("application/pdf");
    expect(bundledDl.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect(bundledDl.rawPayload.length).toBe(initial.items[0].file.size);
    expect((await app.inject({ method: "POST", url: "/api/admin/agreements/aws-baa/upload", headers: { ...H, cookie: staff.cookie }, payload: { size: 10, contentType: "application/pdf" } })).statusCode).toBe(403);
    const admin = await login(app, "root", "admin");
    expect((await app.inject({ method: "POST", url: "/api/admin/agreements/aws-baa/upload", headers: { ...H, cookie: admin.cookie }, payload: { size: 10, contentType: "image/png" } })).json().error.code).toBe("unsupported_type");
    expect((await app.inject({ method: "POST", url: "/api/admin/agreements/nope/upload", headers: { ...H, cookie: admin.cookie }, payload: { size: 10, contentType: "application/pdf" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/admin/agreements/aws-baa/confirm", headers: { ...H, cookie: admin.cookie }, payload: {} })).json().error.code).toBe("upload_missing");
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const bytes = Buffer.from(await pdf.save());
    const presign = (await app.inject({ method: "POST", url: "/api/admin/agreements/aws-baa/upload", headers: { ...H, cookie: admin.cookie }, payload: { size: bytes.length, contentType: "application/pdf" } })).json();
    expect(presign.upload.url).toMatch(/^\/api\/dev\/upload\/agreements\/aws-baa\.pdf$/);
    expect((await app.inject({ method: "PUT", url: presign.upload.url, headers: { "content-type": "application/pdf", "x-requested-with": "helixona" }, payload: bytes })).statusCode).toBe(200);
    // Text bytes declared as a PDF are refused and discarded.
    const fake = (await app.inject({ method: "POST", url: "/api/admin/agreements/anthropic-baa/upload", headers: { ...H, cookie: admin.cookie }, payload: { size: 12, contentType: "application/pdf" } })).json();
    expect((await app.inject({ method: "PUT", url: fake.upload.url, headers: { "content-type": "application/pdf", "x-requested-with": "helixona" }, payload: Buffer.from("not a pdf!!") })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/admin/agreements/anthropic-baa/confirm", headers: { ...H, cookie: admin.cookie }, payload: {} })).json().error.code).toBe("unsupported_type");
    expect((await app.inject({ method: "GET", url: "/api/agreements", headers: { cookie: admin.cookie } })).json().items[1].file.source).toBe("bundled");
    const confirmed = (await app.inject({ method: "POST", url: "/api/admin/agreements/aws-baa/confirm", headers: { ...H, cookie: admin.cookie }, payload: {} })).json();
    expect(confirmed.file).toMatchObject({ size: bytes.length });
    expect(confirmed.file.uploadedAt).toBeTruthy();
    // Signed-in staff see and download the copy; visitors see the status only.
    const listed = (await app.inject({ method: "GET", url: "/api/agreements", headers: { cookie: staff.cookie } })).json();
    expect(listed).toMatchObject({ canDownload: true, uploads: false });
    expect(listed.items[0].file).toMatchObject({ size: bytes.length, source: "uploaded" });
    expect((await app.inject({ method: "GET", url: "/api/agreements" })).json().items[0].file).toBeNull();
    const dl = await app.inject({ method: "GET", url: "/api/agreements/aws-baa/file", headers: { cookie: staff.cookie } });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers["content-type"]).toBe("application/pdf");
    expect(dl.headers["content-disposition"]).toContain('filename="AWS-Business-Associate-Addendum.pdf"');
    expect(dl.rawPayload.length).toBe(bytes.length);
    expect((await app.inject({ method: "GET", url: "/api/agreements/aws-baa/file" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/agreements", headers: { cookie: admin.cookie } })).json().uploads).toBe(true);
    expect((await app.inject({ method: "DELETE", url: "/api/admin/agreements/aws-baa", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(204);
    // Removing the uploaded copy brings the bundled one back.
    const after = (await app.inject({ method: "GET", url: "/api/agreements", headers: { cookie: staff.cookie } })).json();
    expect(after.items[0].file.source).toBe("bundled");
    expect((await app.inject({ method: "GET", url: "/api/agreements/aws-baa/file", headers: { cookie: staff.cookie } })).rawPayload.length).toBe(after.items[0].file.size);
    expect(repos.audit.events.map((e) => e.action)).toEqual(expect.arrayContaining(["admin_agreement_uploaded", "agreement_downloaded", "admin_agreement_removed"]));
    await app.close();
  });
});

describe("Account safety", () => {
  it("an administrator cannot disable their own account, and a disabled account cannot sign in (dev)", async () => {
    const gone: DirectoryUser = { id: "dev-gone", email: "gone@clinic.test", name: "Gone Person", role: "staff", enabled: true, createdAt: "2026-09-01T00:00:00Z", status: "active" };
    const { app } = await makeApp({}, undefined, null, [gone]);
    const admin = await login(app, "root", "admin");
    const self = await app.inject({ method: "POST", url: "/api/admin/users/dev-root/disable", headers: { ...H, cookie: admin.cookie } });
    expect(self.statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: admin.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/auth/dev-login", headers: H, payload: { username: "gone", role: "staff" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/api/admin/users/dev-gone/disable", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(200);
    const blocked = await app.inject({ method: "POST", url: "/api/auth/dev-login", headers: H, payload: { username: "gone", role: "staff" } });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("account_disabled");
    await app.close();
  });
});

describe("Bug reports", () => {
  it("a signed-in user's report reaches the maintainer with who and where; the audit log keeps only that it was sent", async () => {
    const { app, repos, deps } = await makeApp();
    expect((await app.inject({ method: "POST", url: "/api/feedback/bug", headers: H, payload: { description: "The send button does nothing" } })).statusCode).toBe(401);
    const { cookie } = await login(app, "ana");
    expect((await app.inject({ method: "POST", url: "/api/feedback/bug", headers: { ...H, cookie }, payload: { description: "short" } })).statusCode).toBe(400);
    const r = await app.inject({ method: "POST", url: "/api/feedback/bug", headers: { ...H, cookie, "user-agent": "TestBrowser/1.0" }, payload: { description: "The Send button does nothing after I attach a PDF.", page: "/c/01ABC?x=1" } });
    expect(r.statusCode).toBe(200);
    const sender = deps.feedback as MemoryFeedbackSender;
    expect(sender.reports).toHaveLength(1);
    expect(sender.reports[0]).toMatchObject({ reporterEmail: "ana@dev.local", description: "The Send button does nothing after I attach a PDF.", page: "/c/01ABC", userAgent: "TestBrowser/1.0" });
    const { subject, body } = formatBugReport(sender.reports[0]!);
    expect(subject).toContain("Bug report from");
    expect(body).toContain("ana@dev.local");
    expect(body).toContain("Page: /c/01ABC");
    expect(repos.audit.events.some((e) => e.action === "bug_reported")).toBe(true);
    expect(JSON.stringify(repos.audit.events)).not.toContain("attach a PDF");
    await app.close();
  });
});

describe("Bug report delivery (administration)", () => {
  it("shows whether the inbox is confirmed, resends the confirmation and sends a test report", async () => {
    const { app, repos, deps } = await makeApp();
    const staff = await login(app, "ana");
    expect((await app.inject({ method: "GET", url: "/api/admin/feedback", headers: { cookie: staff.cookie } })).statusCode).toBe(403);
    const admin = await login(app, "root", "admin");
    expect((await app.inject({ method: "GET", url: "/api/admin/feedback", headers: { cookie: admin.cookie } })).json()).toEqual({ enabled: true, email: "maintainer@example.test", subscription: "confirmed" });
    expect((await app.inject({ method: "POST", url: "/api/admin/feedback/resend-confirmation", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(200);
    const sender = deps.feedback as MemoryFeedbackSender;
    expect(sender.confirmations).toBe(1);
    expect((await app.inject({ method: "POST", url: "/api/admin/feedback/test", headers: { ...H, cookie: admin.cookie } })).statusCode).toBe(200);
    expect(sender.reports).toHaveLength(1);
    expect(sender.reports[0]).toMatchObject({ reporterEmail: "root@dev.local", page: "/admin" });
    expect(sender.reports[0]!.description).toContain("Test message");
    expect(repos.audit.events.map((e) => e.action)).toEqual(expect.arrayContaining(["admin_feedback_confirmation_resent", "admin_feedback_test"]));
    await app.close();
  });
});

describe("Shared projects", () => {
  const seed: DirectoryUser[] = [
    { id: "dev-bea", email: "bea@dev.local", name: "bea", role: "staff", enabled: true, createdAt: "2026-09-01T00:00:00Z", status: "active" },
    { id: "dev-cara", email: "cara@dev.local", name: "cara", role: "staff", enabled: true, createdAt: "2026-09-01T00:00:00Z", status: "active" },
    { id: "dev-gone", email: "gone@dev.local", name: "gone", role: "staff", enabled: false, createdAt: "2026-09-01T00:00:00Z", status: "active" },
  ];
  type Item = { id: string; projectId: string | null; createdBy?: string; createdByName?: string; busyUntil?: string };
  const listFor = async (app: FastifyInstance, cookie: string) => (await app.inject({ method: "GET", url: "/api/conversations", headers: { cookie } })).json().items as Item[];

  it("members see and continue the same chats; outsiders see nothing; leaving shared hands each chat back to its author", async () => {
    const { app, repos } = await makeApp({}, undefined, null, seed);
    const ana = await login(app, "ana");
    const bea = await login(app, "bea");
    const cara = await login(app, "cara");
    // Ana starts a private project with a chat in it, then shares the project with Bea.
    const p = (await app.inject({ method: "POST", url: "/api/projects", headers: { ...H, cookie: ana.cookie }, payload: { name: "Front desk" } })).json();
    const c1 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet", projectId: p.id } })).json();
    expect(c1).toMatchObject({ createdBy: "dev-ana", createdByName: "ana" });
    expect((await app.inject({ method: "POST", url: `/api/projects/${p.id}/members`, headers: { ...H, cookie: ana.cookie }, payload: { userId: "dev-bea" } })).json().error.code).toBe("not_shared");
    const shared = (await app.inject({ method: "PATCH", url: `/api/projects/${p.id}`, headers: { ...H, cookie: ana.cookie }, payload: { visibility: "shared" } })).json();
    expect(shared).toMatchObject({ visibility: "shared", members: [], canManage: true });
    // The picker offers the clinic's enabled accounts, names and emails only.
    const users = (await app.inject({ method: "GET", url: "/api/users", headers: { cookie: bea.cookie } })).json().items as { id: string; name: string; email: string; role?: string }[];
    expect(users.map((u) => u.id)).toEqual(expect.arrayContaining(["dev-ana", "dev-bea", "dev-cara"]));
    expect(users.some((u) => u.id === "dev-gone")).toBe(false);
    expect(users[0]!.role).toBeUndefined();
    expect((await app.inject({ method: "POST", url: `/api/projects/${p.id}/members`, headers: { ...H, cookie: ana.cookie }, payload: { userId: "dev-gone" } })).statusCode).toBe(404);
    const withBea = (await app.inject({ method: "POST", url: `/api/projects/${p.id}/members`, headers: { ...H, cookie: ana.cookie }, payload: { userId: "dev-bea" } })).json();
    expect(withBea.members).toEqual([expect.objectContaining({ id: "dev-bea", name: "bea", email: "bea@dev.local" })]);
    // Bea sees the project and Ana's chat; she may edit but not manage.
    expect((await app.inject({ method: "POST", url: `/api/projects/${p.id}/members`, headers: { ...H, cookie: bea.cookie }, payload: { userId: "dev-cara" } })).statusCode).toBe(403);
    const beaProjects = (await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: bea.cookie } })).json().items as { id: string; canEdit: boolean; canManage: boolean }[];
    expect(beaProjects.map((x) => x.id)).toEqual([p.id]);
    expect(beaProjects[0]).toMatchObject({ canEdit: true, canManage: false });
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${p.id}`, headers: { ...H, cookie: bea.cookie }, payload: { instructions: "Greet warmly." } })).statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${p.id}`, headers: { ...H, cookie: bea.cookie }, payload: { visibility: "private" } })).statusCode).toBe(403);
    const beaList = await listFor(app, bea.cookie);
    expect(beaList.map((x) => x.id)).toEqual([c1.id]);
    expect(beaList[0]).toMatchObject({ createdBy: "dev-ana", createdByName: "ana", projectId: p.id });
    expect(beaList[0]!.busyUntil).toBeUndefined();
    // Cara, not a member, sees nothing of it.
    expect((await app.inject({ method: "GET", url: "/api/projects", headers: { cookie: cara.cookie } })).json().items).toEqual([]);
    expect((await app.inject({ method: "GET", url: `/api/projects/${p.id}`, headers: { cookie: cara.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c1.id}`, headers: { cookie: cara.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/conversations/${c1.id}/messages`, headers: { ...H, cookie: cara.cookie }, payload: { text: "Let me in" } })).statusCode).toBe(404);
    // Bea continues Ana's chat with the project's instructions; her turn carries her name and Ana sees it.
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${c1.id}/messages`, headers: { ...H, cookie: bea.cookie }, payload: { text: "Hello from Bea" } });
    expect(turn.statusCode).toBe(200);
    expect(parseSse(turn.body).some((e) => e.event === "done")).toBe(true);
    const anaView = (await app.inject({ method: "GET", url: `/api/conversations/${c1.id}`, headers: { cookie: ana.cookie } })).json();
    expect(anaView.conversation.messageCount).toBe(2);
    expect(anaView.messages[0]).toMatchObject({ role: "user", authorId: "dev-bea", authorName: "bea" });
    expect(anaView.messages[1].role).toBe("assistant");
    // Bea can rename, not delete, Ana's chat; a chat she starts in the project is Ana's to see too.
    expect((await app.inject({ method: "PATCH", url: `/api/conversations/${c1.id}`, headers: { ...H, cookie: bea.cookie }, payload: { title: "Team chat" } })).json().title).toBe("Team chat");
    expect((await app.inject({ method: "DELETE", url: `/api/conversations/${c1.id}`, headers: { ...H, cookie: bea.cookie } })).statusCode).toBe(403);
    const c2 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: bea.cookie }, payload: { modelAlias: "sonnet", projectId: p.id } })).json();
    expect(c2).toMatchObject({ createdBy: "dev-bea", createdByName: "bea", projectId: p.id });
    expect((await listFor(app, ana.cookie)).map((x) => x.id).sort()).toEqual([c1.id, c2.id].sort());
    // Removing Bea takes the project and its chats away from her; her chat stays with the team.
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${p.id}/members/dev-bea`, headers: { ...H, cookie: ana.cookie } })).json().members).toEqual([]);
    expect(await listFor(app, bea.cookie)).toEqual([]);
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c2.id}`, headers: { cookie: bea.cookie } })).statusCode).toBe(404);
    expect((await listFor(app, ana.cookie)).map((x) => x.id).sort()).toEqual([c1.id, c2.id].sort());
    // Back to private: Ana's chat returns to her; Bea's goes back to Bea, outside the project.
    expect((await app.inject({ method: "PATCH", url: `/api/projects/${p.id}`, headers: { ...H, cookie: ana.cookie }, payload: { visibility: "private" } })).json().visibility).toBe("private");
    expect((await listFor(app, ana.cookie)).map((x) => [x.id, x.projectId])).toEqual([[c1.id, p.id]]);
    expect((await listFor(app, bea.cookie)).map((x) => [x.id, x.projectId])).toEqual([[c2.id, null]]);
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c2.id}`, headers: { cookie: bea.cookie } })).json().conversation.projectId).toBeNull();
    // Shared again and then deleted: every chat goes home, none is lost.
    await app.inject({ method: "PATCH", url: `/api/projects/${p.id}`, headers: { ...H, cookie: ana.cookie }, payload: { visibility: "shared" } });
    await app.inject({ method: "POST", url: `/api/projects/${p.id}/members`, headers: { ...H, cookie: ana.cookie }, payload: { userId: "dev-bea" } });
    const c3 = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: bea.cookie }, payload: { modelAlias: "sonnet", projectId: p.id } })).json();
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${p.id}`, headers: { ...H, cookie: bea.cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: "DELETE", url: `/api/projects/${p.id}`, headers: { ...H, cookie: ana.cookie } })).statusCode).toBe(204);
    expect((await listFor(app, ana.cookie)).map((x) => [x.id, x.projectId])).toEqual([[c1.id, null]]);
    expect((await listFor(app, bea.cookie)).map((x) => [x.id, x.projectId]).sort()).toEqual([[c2.id, null], [c3.id, null]].sort());
    // The audit log records who was added and removed, never a chat's text.
    const actions = repos.audit.events.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["project_member_add", "project_member_remove", "project_update", "project_delete"]));
    expect(JSON.stringify(repos.audit.events)).not.toContain("Hello from Bea");
    await app.close();
  });

  it("one turn at a time per conversation: a second sender is told it is busy; a stale claim does not block", async () => {
    const { app, repos } = await makeApp();
    const ana = await login(app, "ana");
    const c = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet" } })).json();
    const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    expect(await repos.conversations.lock("dev-ana", c.id, iso(60_000), iso(0))).toBe(true);
    expect(await repos.conversations.lock("dev-ana", c.id, iso(60_000), iso(0))).toBe(false);
    const busy = await app.inject({ method: "POST", url: `/api/conversations/${c.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "Hi" } });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.code).toBe("conversation_busy");
    expect((await app.inject({ method: "GET", url: `/api/conversations/${c.id}`, headers: { cookie: ana.cookie } })).json().conversation.busyUntil).toBeUndefined();
    await repos.conversations.unlock("dev-ana", c.id);
    // A claim whose time has passed (a turn that never released) does not block the next sender.
    expect(await repos.conversations.lock("dev-ana", c.id, iso(-1000), iso(-2000))).toBe(true);
    const ok = await app.inject({ method: "POST", url: `/api/conversations/${c.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "Hi again" } });
    expect(ok.statusCode).toBe(200);
    expect(parseSse(ok.body).some((e) => e.event === "done")).toBe(true);
    // The turn released its claim.
    expect(await repos.conversations.lock("dev-ana", c.id, iso(60_000), iso(0))).toBe(true);
    expect(await repos.conversations.lock("missing", c.id, iso(60_000), iso(0))).toBe(false);
    await app.close();
  });
});

describe("Model access", () => {
  const POLICY = JSON.stringify({ default: ["haiku", "sonnet"], users: { "tom@dev.local": ["opus", "fable"] } });
  it("staff get the policy default, named people their list, administrators everything; a setting made here wins", async () => {
    const { app } = await makeApp({ MODEL_ACCESS: POLICY });
    const avail = async (cookie: string) => {
      const me = (await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json();
      return { models: me.catalog.models.filter((m: { available: boolean }) => m.available).map((m: { alias: string }) => m.alias), def: me.catalog.defaultAlias as string };
    };
    const ana = await login(app, "ana", "staff");
    expect(await avail(ana.cookie)).toEqual({ models: ["haiku", "sonnet"], def: "sonnet" });
    const denied = await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "opus" } });
    expect(denied.statusCode).toBe(400);
    const tom = await login(app, "tom", "staff");
    expect(await avail(tom.cookie)).toEqual({ models: ["opus", "fable"], def: "opus" });
    const adm = await login(app, "root", "admin");
    expect(await avail(adm.cookie)).toEqual({ models: ["haiku", "sonnet", "opus", "fable"], def: "opus" });

    // The listing shows each person's models and where they come from.
    const list = (await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie: adm.cookie } })).json();
    expect(list.defaultModels).toEqual(["haiku", "sonnet"]);
    expect(list.models.map((m: { alias: string }) => m.alias)).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(list.items.find((u: { id: string }) => u.id === "dev-ana")).toMatchObject({ models: ["haiku", "sonnet"], modelsSource: "default" });
    expect(list.items.find((u: { id: string }) => u.id === "dev-tom")).toMatchObject({ models: ["opus", "fable"], modelsSource: "policy" });
    expect(list.items.find((u: { id: string }) => u.id === "dev-root")).toMatchObject({ models: ["haiku", "sonnet", "opus", "fable"], modelsSource: "admin" });

    // A setting for one person: Ana may use Opus only; her open Sonnet conversation continues on Opus at the next message.
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "sonnet" } })).json();
    const set = await app.inject({ method: "POST", url: "/api/admin/users/dev-ana/models", headers: { ...H, cookie: adm.cookie }, payload: { models: ["opus"] } });
    expect(set.json()).toEqual({ ok: true });
    expect(await avail(ana.cookie)).toEqual({ models: ["opus"], def: "opus" });
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie: ana.cookie }, payload: { text: "hello" } });
    expect(turn.statusCode).toBe(200);
    const after = (await app.inject({ method: "GET", url: `/api/conversations/${conv.id}`, headers: { cookie: ana.cookie } })).json();
    expect(after.conversation.modelAlias).toBe("opus");
    expect((await app.inject({ method: "GET", url: "/api/admin/users", headers: { cookie: adm.cookie } })).json().items.find((u: { id: string }) => u.id === "dev-ana")).toMatchObject({ models: ["opus"], modelsSource: "override" });

    // Unknown aliases are refused; clearing the setting returns to the policy; staff cannot set models.
    expect((await app.inject({ method: "POST", url: "/api/admin/users/dev-ana/models", headers: { ...H, cookie: adm.cookie }, payload: { models: ["nope"] } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/admin/users/dev-ana/models", headers: { ...H, cookie: adm.cookie }, payload: { models: null } })).json()).toEqual({ ok: true });
    expect(await avail(ana.cookie)).toEqual({ models: ["haiku", "sonnet"], def: "sonnet" });
    expect((await app.inject({ method: "POST", url: "/api/admin/users/dev-tom/models", headers: { ...H, cookie: ana.cookie }, payload: { models: ["haiku"] } })).statusCode).toBe(403);
    await app.close();
  });
});

describe("Packages", () => {
  it("the assistant builds a package from the attached PDFs; it downloads as PDF and ZIP and its contents can change", async () => {
    const { app } = await makeApp();
    const s = await login(app, "ana");
    const convId = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: s.cookie }, payload: { modelAlias: "opus" } })).json().id as string;
    const upload = async (name: string, pages: number) => {
      const pdf = await PDFDocument.create();
      for (let i = 0; i < pages; i++) pdf.addPage();
      const bytes = Buffer.from(await pdf.save());
      const a = (await app.inject({ method: "POST", url: `/api/conversations/${convId}/attachments`, headers: { ...H, cookie: s.cookie }, payload: { name, size: bytes.length, contentType: "application/pdf" } })).json();
      expect((await app.inject({ method: "PUT", url: a.upload.url, headers: { "content-type": "application/pdf", "x-requested-with": "helixona" }, payload: bytes })).statusCode).toBe(200);
      return { id: a.id as string, name: a.name as string };
    };
    const eob = await upload("EOB March.pdf", 3);
    const note = await upload("Office visit note.pdf", 2);
    const r = await app.inject({ method: "POST", url: `/api/conversations/${convId}/messages`, headers: { ...H, cookie: s.cookie }, payload: { text: "Summarize these and build a package with the originals", attachments: [{ id: eob.id, name: eob.name }, { id: note.id, name: note.name }] } });
    expect(r.statusCode).toBe(200);
    const events = parseSse(r.body);
    const built = events.find((e) => e.event === "package");
    expect(built).toBeTruthy();
    const manifest = built!.data as { id: string; title: string; pages: number; items: Array<{ id: string; included: boolean; startPage: number | null; mergedPages: number | null; source: string }> };
    expect(manifest.title).toBe("Appeal package");
    const included = manifest.items.filter((i) => i.included);
    expect(included.map((i) => i.source)).toEqual(["summary", "chat", "chat"]);
    // Cover (1) + summary (1) + 3 + 2 pages, in that order.
    expect(manifest.pages).toBe(7);
    expect(included[1]).toMatchObject({ id: eob.id, startPage: 3, mergedPages: 3 });
    expect(included[2]).toMatchObject({ id: note.id, startPage: 6, mergedPages: 2 });
    expect(events.some((e) => e.event === "done")).toBe(true);

    // The saved message points at the package; the manifest and the files download.
    const conv = (await app.inject({ method: "GET", url: `/api/conversations/${convId}`, headers: { cookie: s.cookie } })).json();
    const assistant = conv.messages.find((m: { role: string }) => m.role === "assistant");
    expect(assistant.packages).toEqual([{ id: manifest.id, title: "Appeal package" }]);
    expect(JSON.stringify(assistant.content)).toContain("Here is the package");
    const got = await app.inject({ method: "GET", url: `/api/conversations/${convId}/packages/${manifest.id}`, headers: { cookie: s.cookie } });
    expect(got.json()).toMatchObject({ id: manifest.id, pages: 7 });
    expect(got.json().candidates).toBeUndefined(); // object keys stay on the server
    expect(built!.data.candidates).toBeUndefined();
    const pdf = await app.inject({ method: "GET", url: `/api/conversations/${convId}/packages/${manifest.id}/pdf`, headers: { cookie: s.cookie } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["content-disposition"]).toContain('filename="Appeal package.pdf"');
    expect((await PDFDocument.load(pdf.rawPayload)).getPageCount()).toBe(7);
    const zip = await app.inject({ method: "GET", url: `/api/conversations/${convId}/packages/${manifest.id}/zip`, headers: { cookie: s.cookie } });
    expect(zip.statusCode).toBe(200);
    const { default: JSZip } = await import("jszip");
    const names = Object.keys((await JSZip.loadAsync(zip.rawPayload)).files).filter((n) => !n.endsWith("/")).sort();
    expect(names).toEqual(["Appeal package/00 Index.txt", "Appeal package/01 Appeal package - summary.md", "Appeal package/01 Appeal package - summary.pdf", "Appeal package/02 EOB March.pdf", "Appeal package/03 Office visit note.pdf"]);

    // Other contents: the note only, then nothing but the summary. Someone else cannot see it.
    const fewer = await app.inject({ method: "POST", url: `/api/conversations/${convId}/packages/${manifest.id}`, headers: { ...H, cookie: s.cookie }, payload: { documents: [note.id] } });
    expect(fewer.statusCode).toBe(200);
    expect(fewer.json().items.filter((i: { included: boolean }) => i.included).map((i: { id: string }) => i.id)).toEqual(["summary", note.id]);
    expect(fewer.json().pages).toBe(4);
    expect(fewer.json().items.find((i: { id: string }) => i.id === eob.id)).toMatchObject({ included: false });
    const none = await app.inject({ method: "POST", url: `/api/conversations/${convId}/packages/${manifest.id}`, headers: { ...H, cookie: s.cookie }, payload: { documents: [] } });
    expect(none.json().pages).toBe(2);
    const other = await login(app, "pepe");
    expect((await app.inject({ method: "GET", url: `/api/conversations/${convId}/packages/${manifest.id}/pdf`, headers: { cookie: other.cookie } })).statusCode).toBe(404);
    await app.close();
  });
});

describe("OpenAI models", () => {
  const ENV = { NODE_ENV: "test", AUTH_MODE: "dev", STORE_MODE: "memory", LLM_MODE: "fake", SESSION_SECRET: "test-secret-test-secret", WEB_DIST: "/nonexistent" };
  it("are offered only when the server holds an OpenAI key; the placeholder does not count", async () => {
    const { createDeps, secretValue } = await import("../src/server.js");
    const aliases = async (extra: Record<string, string>) => (await createDeps({ ...ENV, ...extra })).catalog.models.map((m) => m.alias);
    expect(await aliases({})).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(await aliases({ OPENAI_API_KEY: "REPLACE_ME_WITH_OPENAI_API_KEY" })).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(await aliases({ OPENAI_API_KEY: "sk-test-key" })).toEqual(["haiku", "sonnet", "opus", "fable", "gpt-luna", "gpt-terra", "gpt-sol", "gpt-astra"]);
    // A key/value secret from the console arrives as JSON: its single value is the key.
    expect(secretValue('{\n  "some-name": "sk-test-key"\n}')).toBe("sk-test-key");
    expect(secretValue("  sk-test-key\n")).toBe("sk-test-key");
    expect(await aliases({ OPENAI_API_KEY: '{"some-name":"sk-test-key"}' })).toContain("gpt-luna");
    expect(await aliases({ OPENAI_API_KEY: '{"some-name":"REPLACE_ME_WITH_OPENAI_API_KEY"}' })).not.toContain("gpt-luna");
    // Served by Amazon Bedrock: no key needed, a Region is, and the prices are Bedrock's (10% over OpenAI's list).
    expect(await aliases({ OPENAI_VIA_BEDROCK: "true" })).toEqual(["haiku", "sonnet", "opus", "fable"]);
    const viaBedrock = (await createDeps({ ...ENV, OPENAI_VIA_BEDROCK: "true", AWS_REGION: "us-east-1" })).catalog;
    expect(viaBedrock.models.map((m) => m.alias)).toEqual(["haiku", "sonnet", "opus", "fable", "gpt-luna", "gpt-terra", "gpt-sol", "gpt-astra"]);
    expect(viaBedrock.models.find((m) => m.alias === "gpt-astra")).toMatchObject({ modelId: "openai.gpt-6.3-astra", priceInPerM: 8.8, priceOutPerM: 44, priceCacheReadPerM: 0.44 });
  });

  it("on Bedrock the request is signed with the AWS credentials and names the US inference profile", async () => {
    const { bedrockOpenAiTransport } = await import("../src/bedrock-openai.js");
    const { OpenAiProvider, bedrockOpenAiModelId } = await import("@helixona/core");
    const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY, token: process.env.AWS_SESSION_TOKEN };
    process.env.AWS_ACCESS_KEY_ID = "AKIATESTTESTTESTTEST";
    process.env.AWS_SECRET_ACCESS_KEY = "test-secret-not-real";
    delete process.env.AWS_SESSION_TOKEN;
    try {
      let seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
      const fetchImpl = (async (url: string, init: RequestInit) => {
        seen = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
        const sse = 'data: {"type":"response.output_text.delta","delta":"Hi"}\n\ndata: {"type":"response.completed","response":{"id":"r","usage":{"input_tokens":3,"output_tokens":1}}}\n\n';
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as never;
      const provider = new OpenAiProvider({ transport: bedrockOpenAiTransport("us-east-1", 5_000, fetchImpl), wireModel: bedrockOpenAiModelId });
      const stream = provider.stream({ model: "openai.gpt-6.2-sol", maxTokens: 1000, effort: "medium", system: [], messages: [{ role: "user", content: "hello" }] }, { signal: new AbortController().signal, conversationId: "c" });
      for await (const _ of stream) void _;
      expect((await stream.finalMessage()).content).toEqual([{ type: "text", text: "Hi", citations: null }]);
      expect(seen!.url).toBe("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/responses");
      expect(seen!.body).toMatchObject({ model: "us.openai.gpt-6.2-sol", store: false, stream: true });
      expect(seen!.headers["authorization"]).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATESTTESTTESTTEST\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=.*host.*x-amz-date/);
      expect(seen!.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      for (const [k, v] of [["AWS_ACCESS_KEY_ID", saved.id], ["AWS_SECRET_ACCESS_KEY", saved.secret], ["AWS_SESSION_TOKEN", saved.token]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("a conversation runs on one, and the policy's \"*\" gives a person every model while staff keep their default", async () => {
    const { createDeps } = await import("../src/server.js");
    const deps = await createDeps({ ...ENV, TRAINING_REQUIRED: "false", AUTO_TITLE: "false", OPENAI_API_KEY: "sk-test-key", MODEL_ACCESS: JSON.stringify({ default: ["haiku", "sonnet"], users: { "tom@dev.local": ["*"] } }) });
    const app = await buildApp(deps);
    const avail = async (cookie: string) => (await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).json().catalog.models.filter((m: { available: boolean }) => m.available).map((m: { alias: string }) => m.alias);
    const ana = await login(app, "ana");
    expect(await avail(ana.cookie)).toEqual(["haiku", "sonnet"]);
    expect((await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: ana.cookie }, payload: { modelAlias: "gpt-sol" } })).statusCode).toBe(400);
    const tom = await login(app, "tom");
    expect(await avail(tom.cookie)).toEqual(["haiku", "sonnet", "opus", "fable", "gpt-luna", "gpt-terra", "gpt-sol", "gpt-astra"]);
    const conv = (await app.inject({ method: "POST", url: "/api/conversations", headers: { ...H, cookie: tom.cookie }, payload: { modelAlias: "gpt-sol" } })).json();
    expect(conv.modelId).toBe("openai.gpt-6.2-sol");
    const turn = await app.inject({ method: "POST", url: `/api/conversations/${conv.id}/messages`, headers: { ...H, cookie: tom.cookie }, payload: { text: "hello" } });
    expect(turn.statusCode, turn.body.slice(0, 300)).toBe(200);
    const done = parseSse(turn.body).find((e) => e.event === "done");
    expect(done?.data["model"], turn.body.slice(0, 400)).toBe("openai.gpt-6.2-sol");
    await app.close();
  });
});
