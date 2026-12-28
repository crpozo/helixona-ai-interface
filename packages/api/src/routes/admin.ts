import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Deps } from "../deps.js";
import { apiError, audit, requireAuth, today } from "../app.js";
import { isBillingViewer } from "../billing/viewer.js";
import { MODEL_ACCESS_SETTING, loadOverrides, policyOf, resolveAccess, type ModelAccessOverrides } from "../model-access.js";
import { aggregateMonths, dailyEstimates, monthsBack, spentSince, type CreditsRecord } from "../billing/monthly.js";

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export function registerAdminRoutes(app: FastifyInstance, deps: Deps): void {
  const admin = requireAuth(["admin"]);
  const now = deps.now ?? (() => new Date());

  // Each account with the models it may use and where that comes from (an override set here, the
  // configured policy, every model as an administrator, or the staff default).
  app.get("/api/admin/users", { preHandler: admin }, async () => {
    const [users, overrides] = await Promise.all([deps.directory.list(), loadOverrides(deps)]);
    const catalogAliases = deps.catalog.models.map((m) => m.alias);
    return {
      items: users.map((u) => {
        const roles = u.role === "admin" ? (["staff", "admin"] as const) : (["staff"] as const);
        const access = resolveAccess(policyOf(deps), overrides, u.email, [...roles], deps.catalog);
        return { ...u, models: catalogAliases.filter((a) => access.aliases.includes(a)), modelsSource: access.source };
      }),
      models: deps.catalog.models.map((m) => ({ alias: m.alias, label: m.label })),
      defaultModels: catalogAliases.filter((a) => (policyOf(deps).default ?? catalogAliases).includes(a)),
    };
  });

  // The models one person may use; `null` removes the override and the policy applies again.
  app.post("/api/admin/users/:id/models", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const aliases = deps.catalog.models.map((m) => m.alias);
    const body = z.object({ models: z.array(z.string().min(2).max(32)).max(aliases.length).nullable() }).safeParse(req.body);
    if (!body.success || body.data.models?.some((a) => !aliases.includes(a))) return apiError(reply, 400, "bad_request", "Invalid request");
    const user = (await deps.directory.list()).find((u) => u.id === id);
    if (!user) return apiError(reply, 404, "not_found", "User not found");
    const key = user.email.trim().toLowerCase();
    const current = (await loadOverrides(deps)) ?? { users: {} };
    const next: ModelAccessOverrides = { users: { ...current.users } };
    if (body.data.models === null) delete next.users[key];
    else next.users[key] = aliases.filter((a) => body.data.models!.includes(a));
    await deps.repos.settings.put(MODEL_ACCESS_SETTING, next);
    await audit(deps, req, { action: "admin_user_models", meta: { targetUserId: id, models: body.data.models === null ? "policy" : next.users[key]!.join(",") } });
    return { ok: true };
  });

  app.post("/api/admin/users", { preHandler: admin }, async (req, reply) => {
    const body = z.object({ email: z.string().email().max(120), name: z.string().trim().min(1).max(80), role: z.enum(["staff", "admin"]) }).safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad_request", "Invalid request");
    // Sign-in is by email whatever its capitals, so the account is stored in lower case.
    const input = { ...body.data, email: body.data.email.trim().toLowerCase() };
    const existing = (await deps.directory.list()).find((x) => x.email.toLowerCase() === input.email);
    if (existing) return apiError(reply, 409, "already_exists", `An account with this email already exists${existing.name ? `, under the name ${existing.name}` : ""}${existing.enabled ? "" : " (disabled)"}. Find it in the list below.`);
    let u;
    try {
      u = await deps.directory.create(input);
    } catch (e) {
      // The directory's error name only (a code); never its message.
      const name = (e as { name?: string }).name ?? "error";
      deps.log.warn("admin_user_create_failed", { error: name });
      if (name === "UsernameExistsException") return apiError(reply, 409, "already_exists", "An account with this email already exists. Reload the page and find it in the list below.");
      if (name === "InvalidParameterException") return apiError(reply, 400, "invalid_email", "The directory did not accept this name or email. Check the email address and try again.");
      if (name === "CodeDeliveryFailureException") return apiError(reply, 502, "invitation_not_sent", "The account was created but the invitation email could not be sent. Reload the page and use Resend invite on its row.");
      if (name === "LimitExceededException" || name === "TooManyRequestsException") return apiError(reply, 429, "directory_busy", "The directory's limit for new accounts or invitation emails was reached. Wait a few minutes (the daily email limit resets within a day) and try again.");
      return apiError(reply, 502, "directory_error", `The account could not be created (${name}). Reload the page to check whether it appears in the list, then try again.`);
    }
    await audit(deps, req, { action: "admin_user_create", meta: { targetUserId: u.id, role: u.role } });
    return reply.code(201).send(u);
  });

  app.post("/api/admin/users/:id/disable", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.session!.userId) return apiError(reply, 400, "bad_request", "You cannot disable your own account");
    await deps.directory.setEnabled(id, false);
    // Revocación real: se borran sus sesiones del lado servidor.
    const n = await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_disable", meta: { targetUserId: id, sessionsRevoked: n } });
    return { ok: true };
  });

  app.post("/api/admin/users/:id/enable", { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string };
    await deps.directory.setEnabled(id, true);
    await audit(deps, req, { action: "admin_user_enable", meta: { targetUserId: id } });
    return { ok: true };
  });

  // Removes the account (an unused invitation, a person who left): the directory entry goes, every
  // session is revoked. What the person wrote stays, under the conversation's retention, for the record.
  app.delete("/api/admin/users/:id", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.session!.userId) return apiError(reply, 400, "bad_request", "You cannot delete your own account");
    const user = (await deps.directory.list()).find((u) => u.id === id);
    if (!user) return apiError(reply, 404, "not_found", "User not found");
    await deps.directory.delete(id);
    const n = await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_delete", meta: { targetUserId: id, role: user.role, status: user.status, sessionsRevoked: n } });
    return { ok: true };
  });

  app.post("/api/admin/users/:id/role", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ role: z.enum(["staff", "admin"]) }).safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad_request", "Invalid request");
    if (id === req.session!.userId) return apiError(reply, 400, "bad_request", "You cannot change your own role");
    await deps.directory.setRole(id, body.data.role);
    // The role lives in the session: revoke the user's sessions so the next sign-in picks it up.
    const n = await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_role", meta: { targetUserId: id, role: body.data.role, sessionsRevoked: n } });
    return { ok: true };
  });

  // Invitation email with a fresh temporary password. For someone who already signed in it resets their
  // password, so their sessions are revoked too.
  app.post("/api/admin/users/:id/invitation/resend", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      await deps.directory.resendInvitation(id);
    } catch (e) {
      deps.log.warn("admin_invitation_resend_failed", { targetUserId: id, error: (e as { name?: string }).name ?? "error" });
      return apiError(reply, 409, "not_invited", "The invitation could not be sent to this account");
    }
    await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_invitation_resent", meta: { targetUserId: id } });
    return { ok: true };
  });

  // Email never arrived: a new temporary password, shown once to the administrator to hand over in
  // person or by phone. The password itself is never logged.
  app.post("/api/admin/users/:id/temporary-password", { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (id === req.session!.userId) return apiError(reply, 400, "bad_request", "Use “Forgot your password?” for your own account");
    let temporaryPassword: string;
    try {
      temporaryPassword = await deps.directory.setTemporaryPassword(id);
    } catch (e) {
      deps.log.warn("admin_temporary_password_failed", { targetUserId: id, error: (e as { name?: string }).name ?? "error" });
      return apiError(reply, 404, "not_found", "User not found");
    }
    const n = await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_temporary_password", meta: { targetUserId: id, sessionsRevoked: n } });
    return { temporaryPassword };
  });

  // Lost or replaced phone: forget the authenticator; the user enrolls a new one at the next sign-in.
  app.post("/api/admin/users/:id/mfa/reset", { preHandler: admin }, async (req) => {
    const { id } = req.params as { id: string };
    await deps.directory.resetMfa(id);
    const n = await deps.repos.sessions.deleteAllForUser(id);
    await audit(deps, req, { action: "admin_user_mfa_reset", meta: { targetUserId: id, sessionsRevoked: n } });
    return { ok: true };
  });

  app.get("/api/admin/audit", { preHandler: admin }, async (req, reply) => {
    // `action` narrows the day to one kind of entry (turn_error, login…); `limit` keeps the newest N.
    const q = z.object({ day: Day.default(today(now)), action: z.string().trim().max(60).optional(), limit: z.coerce.number().int().min(1).max(5000).optional() }).safeParse(req.query);
    if (!q.success) return apiError(reply, 400, "bad_request", "Invalid request");
    let items = await deps.repos.audit.listByDay(q.data.day);
    if (q.data.action) items = items.filter((i) => i.action === q.data.action);
    if (q.data.limit && items.length > q.data.limit) items = items.slice(-q.data.limit);
    await audit(deps, req, { action: "admin_audit_read", meta: { day: q.data.day, ...(q.data.action ? { filter: q.data.action } : {}) } });
    return { items };
  });

  app.get("/api/admin/usage", { preHandler: admin }, async (req, reply) => {
    const q = z.object({ day: Day.default(today(now)) }).safeParse(req.query);
    if (!q.success) return apiError(reply, 400, "bad_request", "Invalid request");
    return { items: await deps.repos.usage.listByDay(q.data.day) };
  });

  // ---- Billing view: usage by month and the credits left, for the administrators named in BILLING_VIEWER_EMAILS.
  const Credits = z.object({ purchasedUsd: z.coerce.number().min(0).max(10_000_000), asOf: Day, note: z.string().trim().max(200).default("") });
  const Budget = z.object({ monthlyUsd: z.coerce.number().min(0).max(10_000_000) });
  interface BudgetRecord { monthlyUsd: number; updatedAt: string; updatedBy: string }
  const notViewer = (reply: Parameters<typeof apiError>[0]) => apiError(reply, 403, "forbidden", "The billing view is limited to the accounts named in the server settings.");

  app.get("/api/admin/billing", { preHandler: admin }, async (req, reply) => {
    const s = req.session!;
    if (!isBillingViewer(deps.config, s)) return notViewer(reply);
    const months = monthsBack(now(), 12);
    const fromDay = `${months[months.length - 1]}-01`;
    const credits = await deps.repos.settings.get<CreditsRecord>("billing-credits");
    // Spending counts from the credits' date, which may be earlier than the months shown.
    const since = credits && credits.asOf < fromDay ? credits.asOf : fromDay;
    const rows = await deps.repos.usage.listFrom(since);
    const anthropic: { configured: boolean; months: Array<{ month: string; costUsd: number }>; sinceAnchorUsd: number | null; fetchedAt: string | null; error: string | null } = { configured: !!deps.billing, months: [], sinceAnchorUsd: null, fetchedAt: null, error: null };
    if (deps.billing) {
      try {
        const r = await deps.billing.report(since);
        anthropic.fetchedAt = r.fetchedAt;
        anthropic.months = months.map((m) => ({ month: m, costUsd: r.days.filter((d) => d.day.startsWith(m)).reduce((n, d) => n + d.usd, 0) }));
        if (credits) anthropic.sinceAnchorUsd = spentSince(r.days, credits.asOf);
      } catch (e) {
        anthropic.error = e instanceof Error ? e.message : "The cost report could not be read";
        deps.log.warn("billing_report_failed", { errorClass: e instanceof Error ? e.name : "unknown" });
      }
    }
    let remaining: { usd: number; spentUsd: number; basis: "anthropic" | "estimate" } | null = null;
    if (credits) {
      const spentUsd = anthropic.sinceAnchorUsd ?? spentSince(dailyEstimates(rows), credits.asOf);
      remaining = { usd: credits.purchasedUsd - spentUsd, spentUsd, basis: anthropic.sinceAnchorUsd !== null ? "anthropic" : "estimate" };
    }
    // The month so far against the budget the administrator set (a guide, not a block).
    const monthly = aggregateMonths(rows, months);
    const thisMonth = months[0]!;
    const budgetRecord = await deps.repos.settings.get<BudgetRecord>("billing-budget");
    const billedThisMonth = anthropic.months.find((m) => m.month === thisMonth)?.costUsd;
    const spentThisMonth = billedThisMonth !== undefined && !anthropic.error && deps.billing ? billedThisMonth : (monthly.find((m) => m.month === thisMonth)?.estimatedUsd ?? 0);
    const budget = budgetRecord ? { monthlyUsd: budgetRecord.monthlyUsd, month: thisMonth, spentUsd: spentThisMonth, remainingUsd: budgetRecord.monthlyUsd - spentThisMonth, basis: billedThisMonth !== undefined && !anthropic.error && deps.billing ? "anthropic" : "estimate", updatedAt: budgetRecord.updatedAt, updatedBy: budgetRecord.updatedBy } : null;
    return { months: monthly, credits, anthropic, remaining, budget };
  });

  app.put("/api/admin/billing/budget", { preHandler: admin }, async (req, reply) => {
    const s = req.session!;
    if (!isBillingViewer(deps.config, s)) return notViewer(reply);
    const body = Budget.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad_request", "Invalid request");
    const record: BudgetRecord = { monthlyUsd: body.data.monthlyUsd, updatedAt: now().toISOString(), updatedBy: s.name };
    await deps.repos.settings.put("billing-budget", record);
    await audit(deps, req, { action: "admin_billing_budget", meta: { monthlyUsd: record.monthlyUsd } });
    return record;
  });

  app.put("/api/admin/billing/credits", { preHandler: admin }, async (req, reply) => {
    const s = req.session!;
    if (!isBillingViewer(deps.config, s)) return notViewer(reply);
    const body = Credits.safeParse(req.body);
    if (!body.success) return apiError(reply, 400, "bad_request", "Invalid request");
    const record: CreditsRecord = { ...body.data, updatedAt: now().toISOString(), updatedBy: s.name };
    await deps.repos.settings.put("billing-credits", record);
    // Amount and date only: the note is free text and stays out of the audit log.
    await audit(deps, req, { action: "admin_billing_credits", meta: { purchasedUsd: record.purchasedUsd, asOf: record.asOf } });
    return record;
  });
}
