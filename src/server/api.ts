import Fastify from "fastify";
import { z } from "zod";
import { Store } from "./store.ts";
import { Engine } from "./engine.ts";
import type { Mission } from "../domain/model.ts";

const short = z.string().trim().min(1).max(160);
const long = z.string().max(50000);
const ref = z.object({ assetId: short, revision: z.number().int().positive() });
const intent = z.enum(["requested", "pending", "deferred"]);
export function makeApi(
  store: Store,
  engine: Engine,
  save: () => Promise<string>,
  info: () => Record<string, unknown>,
  shutdown?: () => void,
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
  app.setErrorHandler((err, req, reply) =>
    reply
      .code(400)
      .send({ error: err instanceof Error ? err.message : "Request failed" }),
  );
  app.get("/api/state", () => ({
    ...store.snapshot(),
    runtime: info(),
    draining: engine.draining,
  }));
  app.get("/api/missions/:id/events", (req) =>
    store.events(z.object({ id: short }).parse(req.params).id),
  );
  app.post("/api/projects", (req) => {
    const x = z
      .object({ name: short, description: long.default("") })
      .parse(req.body);
    return store.createProject(x.name, x.description);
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
        intent: intent.default("pending"),
        inputs: z.array(ref).max(100).default([]),
      })
      .parse(req.body);
    return store.createMission(x);
  });
  app.post("/api/missions/:id/intent", (req) =>
    store.setIntent(
      z.object({ id: short }).parse(req.params).id,
      z.object({ intent }).parse(req.body).intent,
    ),
  );
  app.post("/api/missions/:id/interrupt", (req) => {
    engine.interrupt(z.object({ id: short }).parse(req.params).id);
    return { ok: true };
  });
  app.post("/api/missions/:id/retry", (req) => {
    store.retry(z.object({ id: short }).parse(req.params).id);
    return { ok: true };
  });
  app.post("/api/missions/:id/revise", (req) => {
    store.revise(
      z.object({ id: short }).parse(req.params).id,
      z.object({ instruction: long.min(1) }).parse(req.body).instruction,
    );
    return { ok: true };
  });
  app.post("/api/missions/:id/finalize", (req) => {
    const x = z
      .object({
        outcome: z.enum(["accepted", "rejected", "cancelled"]),
        feedback: long.default(""),
      })
      .parse(req.body);
    return store.finalize(
      z.object({ id: short }).parse(req.params).id,
      x.outcome,
      x.feedback,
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
