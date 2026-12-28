import { diagnose } from "./diagnostics.ts";
import type { RuntimeSettings } from "./settings.ts";
import type { Settings } from "../domain/environment.ts";
import Fastify from "fastify";
import { z } from "zod";
import { Store, TargetConflict } from "./store.ts";
import { preview } from "./preview.ts";
import { currentStep, operations } from "../domain/workflow.ts";
import type { Mission, UpdateRequest, Workspace } from "../domain/model.ts";
import { approvedDelivery, workflowEvidence } from "../updater/state.ts";
import { Engine } from "./engine.ts";

const short = z.string().trim().min(1).max(160);
const long = z.string().max(50000);
const ref = z.object({ assetId: short, revision: z.number().int().positive() });
const filterRef = z.strictObject({ filterId: short, revision: z.number().int().positive() });
const filterDefinition = z.strictObject({
  name: short,
  description: z.string().max(4000).default(""),
  conditions: z.strictObject({
    outcome: z.enum(["accepted", "rejected", "cancelled"]).optional(),
    missionId: short.optional(),
    agentId: short.optional(),
    kind: z.enum(["report", "log", "memory"]).optional(),
    nameContains: z.string().trim().max(320).optional(),
    decisionOutputOnly: z.boolean().optional(),
  }).nullable(),
  include: z.array(ref).default([]),
  exclude: z.array(ref).default([]),
});
const filterChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("create"), definition: filterDefinition }),
  z.strictObject({ action: z.literal("edit"), target: filterRef, definition: filterDefinition }),
  z.strictObject({ action: z.literal("delete"), target: filterRef }),
]);
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const delivery = {
  artifactId: short, missionId: short, executionId: short,
  output: ref, commit: sha,
};
const step = z.strictObject({
  id: short, actor: z.enum(["Agent", "Human", "System"]), action: z.enum(Object.keys(operations) as (keyof typeof operations)[]),
  objective: short, instruction: z.string().trim().min(1).max(8000),
  required: z.boolean(), dependsOn: z.array(short).max(32),
  condition: z.enum(Object.values(operations).map(op => op[1])), requireNote: z.boolean().optional(),
});
const intent = z.enum(["requested", "pending", "deferred"]);
const target = z.strictObject({
  status: z.enum(["queued", "running", "blocked", "review"]),
  version: z.number().int().nonnegative(),
  taskId: short,
  executionId: short.nullable(),
  output: ref.nullable(),
});
export function makeApi(
  store: Store,
  engine: Engine,
  save: () => Promise<string>,
  info: () => Record<string, unknown>,
  shutdown?: () => void,
  apply?: (request: UpdateRequest) => Promise<void>,
  environment?: {
    settings: RuntimeSettings;
    port: () => number;
    changed: (previous: Settings) => void;
    commit?: string;
    webApply: boolean;
    workflowApply: boolean;
    check?: typeof diagnose;
  },
) {
  const app = Fastify({ logger: false, bodyLimit: 1_048_576 });
  app.addHook("onRequest", async (req, reply) => {
    // This service is intentionally local-only. Do not accept cross-site browser commands.
    const host = req.headers.host?.split(":")[0];
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]")
      return reply.code(403).send({ error: "Local access required" });
    const origin = req.headers.origin;
    if (origin) {
      try {
        const u = new URL(origin);
        if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))
          return reply.code(403).send({ error: "Cross-origin access denied" });
      } catch {
        return reply.code(403).send({ error: "Invalid origin" });
      }
    }
    if (
      req.method !== "GET" &&
      req.method !== "HEAD" &&
      req.headers["sec-fetch-site"] === "cross-site"
    )
      return reply.code(403).send({ error: "Cross-site request denied" });
    reply.header("Cache-Control", "no-store");
    if (
      engine.draining &&
      req.method === "POST" &&
      !req.url.endsWith("/interrupt")
    )
      return reply.code(503).send({ error: "Shutdown in progress" });
  });
  // A request may still be uploading its body when draining starts.
  app.addHook("preHandler", async (req, reply) => {
    if (engine.draining && req.method === "POST" &&
        req.routeOptions.url !== "/api/missions/:id/interrupt" &&
        req.routeOptions.url !== "/api/missions/:id/questions/interrupt")
      return reply.code(503).send({ error: "Shutdown in progress" });
  });
  app.setErrorHandler((err, req, reply) =>
    reply
      .code(err instanceof TargetConflict ? 409 : 400)
      .send({ error: err instanceof Error ? err.message : "Request failed" }),
  );
  app.get("/api/state", () => ({
    ...store.snapshot(),
    runtime: info(),
    draining: engine.draining,
  }));
  if (environment) {
    const { settings, port, changed, commit, webApply, workflowApply, check = diagnose } = environment;
    const view = () => ({
      ...settings.view(port()),
      report: JSON.parse(String(store.db.prepare(
        "SELECT data FROM records WHERE kind='environmentCheck' ORDER BY rowid DESC LIMIT 1"
      ).get()?.data ?? "null")),
    });
    app.get("/api/settings", view);
    app.post("/api/settings", req => {
      const previous = settings.effective;
      settings.update(req.body);
      changed(previous);
      return view();
    });
    let checking = false;
    app.post("/api/environment/check", async req => {
      if (!z.strictObject({}).safeParse(req.body).success) throw new Error("診断パラメーターは指定できません。");
      if (checking) throw new TargetConflict("診断中です。完了を待ってください。");
      checking = true;
      try {
        const report = await check({
          settings: settings.effective, dataDir: settings.dataDir, port: port(), listening: app.server.listening,
          commit, connected: Boolean(process.connected), webApply, workflowApply, legacyUpdater: settings.legacyUpdater,
        });
        return store.put("environmentCheck", report.id, report);
      } finally { checking = false; }
    });
  }
  function development() {
    if (!engine.development) throw new TargetConflict("開発 Workspace が無効です。");
    return engine.development;
  }
  app.get("/api/workspaces/:id/diff", req => {
    const { id } = z.object({ id: short }).parse(req.params);
    return development().diff(store.get<Workspace>("workspace", id));
  });
  app.post("/api/git/push", async req => {
    const request = z.strictObject({
      ...delivery, remote: z.string().min(1), branch: short,
      approval: z.enum(["push", "push-main"]), previousId: short.nullable(),
    }).parse(req.body);
    return development().push(store, request);
  });
  app.post("/api/updates/apply", async (req, reply) => {
    const request = z.strictObject({ ...delivery, from: sha, approval: z.literal("apply"), previousId: short.nullable() }).parse(req.body);
    const runtime = info();
    if (!apply || !runtime.managed || request.from !== runtime.commit || request.commit === request.from)
      throw new TargetConflict("Updater と稼働コミットを再確認してください。");
    approvedDelivery(store.path, request, development().repository);
    await apply(request);
    return reply.code(202).send({ ok: true });
  });
  app.get("/api/missions/:id/events", (req) =>
    store.events(z.object({ id: short }).parse(req.params).id),
  );
  app.post("/api/missions/:id/questions", (req, reply) => {
    const { id } = z.object({ id: short }).parse(req.params);
    const x = z.strictObject({
      target, question: z.string().trim().min(1).max(8000), previousTurnId: short.nullable(),
    }).parse(req.body);
    const turn = engine.ask(id, x.target, x.question, x.previousTurnId);
    return reply.code(202).send(turn);
  });
  app.post("/api/missions/:id/questions/interrupt", (req) => {
    const { id } = z.object({ id: short }).parse(req.params);
    const x = z.strictObject({ target, turnId: short }).parse(req.body);
    engine.interruptReview(id, x.target, x.turnId);
    return { ok: true };
  });
  app.post("/api/projects", (req) => {
    const x = z
      .object({ name: short, description: long.default("") })
      .parse(req.body);
    return store.createProject(x.name, x.description);
  });
  app.post("/api/products/:id/filters", req => {
    const { id } = z.object({ id: short }).parse(req.params);
    return store.changeFilter(id, filterChange.parse(req.body));
  });
  app.post("/api/agents", (req) => {
    const x = z
      .object({
        name: short,
        profile: long.default(""),
        harness: z.enum(["demo", "codex"]),
      })
      .parse(req.body);
    return store.createAgent(x.name, x.profile, x.harness);
  });
  app.post("/api/missions", (req) => {
    const x = z
      .object({
        title: short,
        projectId: short,
        agentId: short,
        objective: long.min(1),
        currentState: long.default(""),
        desiredState: long.default(""),
        workflow: long.default(""),
        steps: z.array(step).min(1).max(32).optional(),
        intent: intent.default("pending"),
        development: z.strictObject({ base: sha }).optional(),
        inputs: z.array(ref).max(100).default([]),
        inputFilter: filterRef.extend({
          reviewedHeadRevision: z.number().int().positive().optional(),
          refs: z.array(ref).max(100),
        }).optional(),
      })
      .parse(req.body);
    const runtime = store.releases?.();
    if (x.steps && runtime?.commit && !runtime.workflowApply)
      throw new TargetConflict("構造化 Workflow の発行前に Updater の移行が必要です。");
    return store.createMission({ ...x, development: x.development && development().pin(x.development.base) });
  });
  const previews = new Map<string, Awaited<ReturnType<typeof preview>>>();
  app.addHook("onClose", async () => {
    for (const session of previews.values()) await session.close();
    previews.clear();
  });
  app.post("/api/missions/:id/workflow", async (req, reply) => {
    const { id } = z.object({ id: short }).parse(req.params);
    const x = z.strictObject({
      target, stepId: short, feedback: long.optional(), commit: sha.optional(), from: sha.optional(),
      previousId: short.nullable().optional(),
      action: z.enum(["confirm", "skip", "run", "approve", "apply", "start", "stop", "retry"]),
    }).parse(req.body);
    if (x.action === "apply" && (!apply || !engine.development)) throw new TargetConflict();
    if (x.action === "stop" && !previews.has(id)) throw new TargetConflict();
    const request = store.workflowAction(id, x);
    if (x.action === "start") {
      const m = store.get<Mission>("mission", id);
      const attempt = currentStep(m)!.executionId!;
      try {
        if (development().repository !== m.development?.repository) throw new TargetConflict();
        const session = await preview(development().repository, x.commit!, () => {
          previews.delete(id);
          store.previewResult(id, attempt, { error: "プレビューが予期せず終了しました。" });
        });
        previews.set(id, session);
        store.previewResult(id, attempt, { ready: session.info });
        return session.info;
      } catch (error) {
        await previews.get(id)?.close();
        previews.delete(id);
        store.previewResult(id, attempt, { error: String(error) });
        throw error;
      }
    }
    if (x.action === "stop") {
      const session = previews.get(id)!;
      previews.delete(id);
      const attempt = currentStep(store.get<Mission>("mission", id))!.executionId!;
      await session.close();
      store.previewResult(id, attempt, { stopped: true });
    }
    if (request && "operationId" in request) {
      try {
        workflowEvidence(store.path, request, development().repository);
        await apply!(request); // IPC acknowledgement only. Never occupy the worker during drain.
      } catch (error) {
        store.reconcileUpdates(true, request.operationId);
        throw error;
      }
      return reply.code(202).send({ operationId: request.operationId });
    }
    return { ok: true };
  });
  app.post("/api/missions/:id/intent", (req) => {
    const x = z.object({ intent, target }).parse(req.body);
    return store.setIntent(
      z.object({ id: short }).parse(req.params).id,
      x.intent,
      x.target,
    );
  });
  app.post("/api/missions/:id/interrupt", (req) => {
    engine.interrupt(
      z.object({ id: short }).parse(req.params).id,
      z.object({ target }).parse(req.body).target,
    );
    return { ok: true };
  });
  app.post("/api/missions/:id/retry", (req) => {
    store.retry(
      z.object({ id: short }).parse(req.params).id,
      z.object({ target }).parse(req.body).target,
    );
    return { ok: true };
  });
  app.post("/api/missions/:id/revise", (req) => {
    const x = z.object({ instruction: long.min(1), target }).parse(req.body);
    store.revise(
      z.object({ id: short }).parse(req.params).id,
      x.instruction,
      x.target,
    );
    return { ok: true };
  });
  app.post("/api/missions/:id/finalize", (req) => {
    const x = z
      .object({
        outcome: z.enum(["accepted", "rejected", "cancelled"]),
        feedback: long.default(""),
        target,
      })
      .parse(req.body);
    return store.finalize(
      z.object({ id: short }).parse(req.params).id,
      x.outcome,
      x.feedback,
      x.target,
    );
  });
  app.post("/api/save", async () => ({ path: await save() }));
  app.post("/api/shutdown", async (req, reply) => {
    if (!shutdown) return reply.code(503).send({ error: "Unavailable" });
    engine.draining = true;
    setTimeout(shutdown, 100);
    return { ok: true };
  });
  return app;
}
