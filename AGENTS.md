# Agent Orchestrator — development instructions

- Preserve the domain design: Project, Mission (desired delta and workflow requirements), Task, Execution, Artifact (1:1 per finalized Mission), Product, fixed Asset revisions, Agent and Memory.
- Never implicitly resolve a reference to latest. Do not overwrite finalized Artifacts or historical Asset revisions; append new records instead.
- Record failed, cancelled and interrupted jobs. Require explicit retry when the outcome of an external action is uncertain.
- Human decisions are independent from execution state. Do not auto-approve review or execute pending/deferred work.
- Begin with the smallest useful implementation, extend incrementally. Keep the domain and runtime adapters independent of UI and specific model tools.
- Run pnpm test and pnpm build for changes. Add regression tests for state transitions and migration behavior.
- Do not deploy, push, merge, or change credentials without human authorization. Perform modifications in an isolated checkout, not the running orchestrator.
- Report changed files, evidence, tests, remaining concerns, and proposed next steps. Do not misrepresent Demo or mock CLI outputs as real model work.
- See README.md and docs/bootstrap.md.
