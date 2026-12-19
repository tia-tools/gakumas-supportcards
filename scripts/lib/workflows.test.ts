/**
 * The workflows cannot be run locally, so the properties that make them safe are pinned here:
 * what triggers them, what they may write, that only `main` is ever deployed, that every gate
 * sits before the merge, and that no step splices an expression into a shell script.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { load } from "js-yaml";

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  "continue-on-error"?: boolean;
}
interface Job {
  steps?: Step[];
  uses?: string;
  needs?: string | string[];
  if?: string;
  secrets?: string;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
}
interface Workflow {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, Job>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isJob = (value: unknown): value is Job => isRecord(value) && (value.steps === undefined || (Array.isArray(value.steps) && value.steps.every(isRecord)));
const isWorkflow = (value: unknown): value is Workflow =>
  isRecord(value) && isRecord(value.on) && isRecord(value.permissions) && isRecord(value.jobs) && Object.values(value.jobs).every(isJob);

function read(name: string): { text: string; wf: Workflow } {
  const text = readFileSync(`.github/workflows/${name}`, "utf8");
  const wf = load(text);
  if (!isWorkflow(wf)) throw new Error(`${name} does not have the shape of a workflow`);
  return { text, wf };
}
const stepsOf = (wf: Workflow, job: string): Step[] => wf.jobs[job]?.steps ?? [];
const indexOfRun = (steps: Step[], needle: string): number => steps.findIndex((s) => (s.run ?? "").includes(needle));

/**
 * The actions a workflow may use, by name. Each must be pinned to a full commit hash, which
 * Dependabot keeps current together with its version comment (first plan, decision D47): a tag can
 * be moved to other code, a commit cannot.
 */
const ALLOWED_ACTIONS = ["actions/checkout", "oven-sh/setup-bun", "astral-sh/setup-uv", "Taka499/nudge/actions/notify", "Taka499/nudge/actions/cloudflare-token"];
/** The whole `uses:` value: one name, one `@`, a full commit hash, nothing after it. */
const PINNED = /^([^@\s]+)@[0-9a-f]{40}$/;
const actionName = (uses: string): string => uses.split("@")[0] ?? uses;
const branchesOf = (trigger: unknown): unknown =>
  typeof trigger === "object" && trigger !== null && "branches" in trigger ? trigger.branches : undefined;

for (const name of ["deploy.yml", "update-data.yml", "check.yml", "cloudflare-token.yml"]) {
  describe(name, () => {
    const { text, wf } = read(name);

    test("opens by stating what it guards", () => {
      expect(text.startsWith("# Guards: ")).toBe(true);
    });

    test("uses only the allowed actions, each pinned to a full commit hash, and never pull_request_target", () => {
      const used = Object.values(wf.jobs).flatMap((j) => (j.steps ?? []).map((s) => s.uses).filter((u): u is string => u !== undefined));
      for (const u of used) {
        expect(u).toMatch(PINNED);
        expect(ALLOWED_ACTIONS).toContain(PINNED.exec(u)?.[1] ?? "");
      }
      expect(Object.keys(wf.on)).not.toContain("pull_request_target");
    });

    test("no shell script has an expression spliced into it; values arrive through env", () => {
      for (const job of Object.values(wf.jobs)) for (const s of job.steps ?? []) expect(s.run ?? "").not.toContain("${{");
    });
  });
}

// The two workflows that publish build from main and nothing else; check.yml tests the pull request's own code.
for (const name of ["deploy.yml", "update-data.yml"]) {
  test(`${name} checks out main explicitly, wherever it checks out`, () => {
    const checkouts = Object.values(read(name).wf.jobs).flatMap((job) => (job.steps ?? []).filter((s) => s.uses?.startsWith("actions/checkout@")));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const c of checkouts) expect(c.with?.ref).toBe("main");
  });
}

describe("check.yml", () => {
  const { wf } = read("check.yml");
  const steps = stepsOf(wf, "check");

  test("runs on pull requests into develop only, and can write nothing", () => {
    expect(Object.keys(wf.on)).toEqual(["pull_request"]);
    expect(branchesOf(wf.on.pull_request)).toEqual(["develop"]);
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  test("runs every check deploy.yml runs before production", () => {
    for (const gate of ["bun test", "bun run type-check", "bun run lint", "check-score-stability.ts", "bun run build"]) {
      expect(indexOfRun(steps, gate)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("deploy.yml", () => {
  const { wf } = read("deploy.yml");

  test("runs for pushes to main only, on call and by hand, and can write nothing", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["push", "workflow_call", "workflow_dispatch"]);
    expect(branchesOf(wf.on.push)).toEqual(["main"]);
    expect(wf.permissions).toEqual({ contents: "read" });
  });

  test("tests, type check and snapshot check all come before the deploy", () => {
    const steps = stepsOf(wf, "deploy");
    const deploy = indexOfRun(steps, "wrangler@4 deploy");
    expect(deploy).toBeGreaterThan(0);
    for (const gate of ["bun test", "bun run type-check", "bun run lint", "check-score-stability.ts", "bun run build"]) {
      const i = indexOfRun(steps, gate);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(deploy);
    }
  });
});

describe("update-data.yml", () => {
  const { wf } = read("update-data.yml");
  const steps = stepsOf(wf, "update");

  test("runs on a schedule and by hand, with exactly the permissions it needs", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    // Nothing at workflow level; only notify can mint an OIDC token, and deploy only reads.
    expect(wf.permissions).toEqual({});
    expect(wf.jobs.update?.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write" });
    expect(wf.jobs.deploy?.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.notify?.permissions).toEqual({ "id-token": "write" });
  });

  test("every gate comes before the merge, and none of them may be skipped on failure", () => {
    const merge = indexOfRun(steps, "gh pr merge");
    expect(merge).toBeGreaterThan(0);
    for (const gate of ["bun run generate", "bun test", "bun run type-check", "bun run lint", "check-score-stability.ts --base HEAD"]) {
      const i = indexOfRun(steps, gate);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(merge);
      expect(steps[i]?.["continue-on-error"]).toBeUndefined();
    }
  });

  test("only the image steps are best-effort", () => {
    const soft = steps.filter((s) => s["continue-on-error"] === true).map((s) => (s.uses ? actionName(s.uses) : s.name));
    expect(soft).toEqual(["astral-sh/setup-uv", "Images for cards the site does not show yet"]);
  });

  test("a failed image step reaches Discord, although the job it sits in still succeeds", () => {
    // continue-on-error turns the step's failure into a success conclusion; only its outcome keeps it.
    const images = steps.find((s) => s.name === "Images for cards the site does not show yet");
    expect(images?.id).toBe("images");
    expect(wf.jobs.update?.outputs?.images).toBe("${{ steps.images.outcome }}");
    const notify = stepsOf(wf, "notify").find((s) => actionName(s.uses ?? "") === "Taka499/nudge/actions/notify");
    expect(String(notify?.with?.title)).toContain("needs.update.outputs.images == 'failure' && ', images failure'");
    // The step also runs when nothing changed, which otherwise keeps notify quiet.
    expect(notify?.if ?? "").toContain("needs.update.outputs.images == 'failure'");
  });

  test("the image steps run on every run that passes the gates, so a failed or early one is tried again without a data change", () => {
    // No condition of their own: a run that found nothing new retries what the site still lacks (#84).
    const image = steps.findIndex((s) => s.name === "Images for cards the site does not show yet");
    const uv = steps.findIndex((s) => actionName(s.uses ?? "") === "astral-sh/setup-uv");
    for (const i of [uv, image]) {
      expect(steps[i]?.if).toBeUndefined();
    }
    expect(uv).toBeLessThan(image);
    // A failed gate still stops them: they come after every gate, which may not be skipped on failure.
    for (const gate of ["bun run generate", "bun test", "bun run type-check", "bun run lint", "check-score-stability.ts --base HEAD"]) {
      expect(indexOfRun(steps, gate)).toBeLessThan(uv);
    }
  });

  test("the image step uploads icons before the sprite sheets built from them, which upload their index last", () => {
    // An icon the stored sheet index names is taken as stored without asking the site (decision K12
    // of docs/plans/EXECPLAN_SKILLCARD_DATA_AND_ICONS.md), which holds only while sheets follow their icons.
    const run = steps.find((s) => s.name === "Images for cards the site does not show yet")?.run ?? "";
    const commands = run.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    expect(commands).toEqual(["./fetch-vendor.sh", "uv sync --frozen", "uv run extract.py --only-missing", "uv run upload.py", "uv run sheets.py"]);
  });

  test("merges with a merge commit, never a squash or a rebase, and never pushes to main directly", () => {
    const scripts = steps.map((s) => s.run ?? "").join("\n");
    expect(scripts).toContain("gh pr merge");
    expect(scripts).toContain("--merge");
    expect(scripts).not.toMatch(/--squash|--rebase|push origin main/);
    expect(scripts).not.toMatch(/git push[^\n]*(--force|-f\b)/); // `gh label create --force` is an upsert, not a push
  });

  test("runs daily at 11:30 and 20:30 JST (D46)", () => {
    expect(wf.on.schedule).toEqual([
      { cron: "30 11 * * *", timezone: "Asia/Tokyo" },
      { cron: "30 20 * * *", timezone: "Asia/Tokyo" },
    ]);
  });

  test("tells Discord in a last job, after any update or deploy that did not succeed, a change, a manual run, and on Monday mornings (D43, D46)", () => {
    const notify = wf.jobs.notify;
    expect(notify?.needs).toEqual(["update", "deploy"]);
    expect(notify?.if).toBe("always()");
    const own = stepsOf(wf, "notify");
    expect(own[0]?.id).toBe("when");
    // Monday in Japan, where the schedule is set, not in UTC.
    expect(own[0]?.run).toContain("TZ=Asia/Tokyo date +%u");
    const last = own[own.length - 1];
    expect(actionName(last?.uses ?? "")).toBe("Taka499/nudge/actions/notify");
    const condition = last?.if ?? "";
    for (const part of [
      "needs.update.result != 'success'",
      "needs.deploy.result != 'success' && needs.deploy.result != 'skipped'",
      "needs.update.outputs.changed == 'true'",
      "github.event_name == 'workflow_dispatch'",
      // Only the morning run says the weekly sign of life, so a Monday says it once.
      "(github.event.schedule == '30 11 * * *' && steps.when.outputs.weekday == '1')",
    ]) {
      expect(condition).toContain(part);
    }
    expect(steps.some((s) => actionName(s.uses ?? "") === "Taka499/nudge/actions/notify")).toBe(false);
  });

  test("deploys through deploy.yml once the data has merged into main, also when a later step of the update failed", () => {
    expect(wf.jobs.deploy?.uses).toBe("./.github/workflows/deploy.yml");
    expect(wf.jobs.deploy?.needs).toBe("update");
    // The built-in token's merge triggers no push deploy, so a deploy skipped here would leave main's data off the site.
    expect(wf.jobs.deploy?.if).toBe("!cancelled() && needs.update.outputs.merged == 'true'");
    expect(wf.jobs.update?.outputs?.merged).toBe("${{ steps.merge.outputs.merged }}");
    // Set by the step that merges, only when gh pr merge succeeded or GitHub says the pull request is merged.
    const merge = steps.find((s) => s.id === "merge");
    expect(merge?.run).toMatch(/if gh pr merge [^\n]*; then echo "merged=true" >> "\$GITHUB_OUTPUT"; exit 0; fi/);
    expect(merge?.run).toMatch(/if \[ "\$\(gh pr view "\$url" --json state --jq \.state\)" = "MERGED" \]; then\n\s*echo "merged=true" >> "\$GITHUB_OUTPUT"\n/);
    expect(merge?.run?.split("merged=true")).toHaveLength(3);
    expect(steps.filter((s) => (s.run ?? "").includes("merged=true"))).toEqual(merge ? [merge] : []);
    expect(wf.jobs.deploy?.secrets).toBe("inherit");
  });
});

describe("cloudflare-token.yml", () => {
  const { wf } = read("cloudflare-token.yml");
  const steps = stepsOf(wf, "check");

  test("runs on Monday mornings JST and by hand, and its check can do nothing but mint an OIDC token", () => {
    expect(Object.keys(wf.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(wf.on.schedule).toEqual([{ cron: "17 9 * * 1", timezone: "Asia/Tokyo" }]);
    expect(wf.permissions).toEqual({});
    expect(Object.keys(wf.jobs)).toEqual(["check", "keep-alive"]);
    expect(wf.jobs.check?.permissions).toEqual({ "id-token": "write" });
  });

  test("checks the very token deploy.yml deploys with, as an account-owned token, through Nudge", () => {
    expect(steps.map((s) => actionName(s.uses ?? ""))).toEqual(["Taka499/nudge/actions/cloudflare-token"]);
    const token = "${{ secrets.CLOUDFLARE_API_TOKEN }}";
    expect(steps[0]?.with).toEqual({ endpoint: "https://nudge.tia.run", token, "account-id": "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}" });
    expect(read("deploy.yml").text).toContain(`CLOUDFLARE_API_TOKEN: ${token}`);
  });
});

// GitHub disables a public repository's schedules after 60 days without activity; that re-enabling prevents it is
// likely, not documented or proven (Taka499/nudge, decision A31).
describe("every scheduled workflow re-enables itself", () => {
  for (const name of readdirSync(".github/workflows").filter((file) => /\.ya?ml$/.test(file) && "schedule" in read(file).wf.on)) {
    test(`${name}: a job of its own, waiting for nothing, that may only manage workflows`, () => {
      const job: unknown = read(name).wf.jobs["keep-alive"];
      expect(job).toEqual({
        "runs-on": "ubuntu-latest",
        "timeout-minutes": 5,
        permissions: { actions: "write" },
        steps: [
          {
            name: "Re-enable this workflow",
            env: { GH_TOKEN: "${{ github.token }}" },
            run: [
              `state="$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/${name}" --jq .state)"`,
              `if [ "$state" != disabled_manually ]; then gh api --silent -X PUT "repos/$GITHUB_REPOSITORY/actions/workflows/${name}/enable"; fi`,
              "",
            ].join("\n"),
          },
        ],
      });
    });
  }
});
