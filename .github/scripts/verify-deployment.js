const { deploymentBase, reconciliation, targeted } = require("./deployment-base");

const sha = /^[a-f0-9]{40}$/;

async function requireReviewers(github, repo, environment) {
  const { data } = await github.rest.repos.getEnvironment({ ...repo, environment_name: environment });
  if (!data.protection_rules?.some(rule => rule.type === "required_reviewers")) {
    throw new Error(`${environment} must have required reviewers`);
  }
}

async function verifyPreview(github, context) {
  const { PR, HEAD_SHA, SCOPE } = process.env;
  if (context.eventName !== "workflow_dispatch" || SCOPE !== "affected") {
    throw new Error("Previews require manual dispatch with affected scope");
  }
  if (!/^[1-9][0-9]*$/.test(PR) || !sha.test(HEAD_SHA)) {
    throw new Error("Provide a PR number and the full reviewed head SHA");
  }

  await requireReviewers(github, context.repo, "tg-preview");
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: Number(PR) });
  if (pr.state !== "open" || pr.base.ref !== "main" || pr.head.sha !== HEAD_SHA) {
    throw new Error("The reviewed revision must still be the head of an open PR targeting main");
  }
  if (pr.head.repo?.full_name !== process.env.GITHUB_REPOSITORY || pr.user.type !== "User") {
    throw new Error("Forks and bots are only eligible for credential-free validation");
  }
  return { revision: pr.head.sha, base: pr.base.sha };
}

async function verifyMain(github, context, mode) {
  const { PR, HEAD_SHA, SCOPE, BASE } = process.env;
  if (PR !== "0" || HEAD_SHA) throw new Error("PR inputs require preview mode");
  if (context.eventName === "push") {
    if (SCOPE !== "affected") throw new Error("Pushes must use affected scope");
    if (context.repo.repo === "infra-admin" && mode !== "plan") {
      throw new Error("Administrative applies require manual dispatch");
    }
  }
  if (mode === "destructive") {
    if (context.eventName !== "workflow_dispatch" || !SCOPE || ["affected", "all"].includes(SCOPE)) {
      throw new Error("Destructive runs require manual dispatch for one exact unit");
    }
    await requireReviewers(github, context.repo, "tg-destructive");
  }
  if (mode === "plan") return { revision: context.sha, base: BASE || context.payload.before };

  if (process.env.GITHUB_RUN_ATTEMPT !== "1") {
    throw new Error("Start a new deployment instead of retrying an earlier apply.");
  }
  const { data: main } = await github.rest.repos.getCommit({ ...context.repo, ref: "main" });
  if (main.sha !== context.sha) throw new Error("Main advanced. The next deployment will include outstanding changes.");

  const base = SCOPE === "affected" ? await deploymentBase(github, context) : "";
  const marker = ["affected", "all"].includes(SCOPE) ? reconciliation : targeted;
  return { revision: context.sha, base, marker };
}

module.exports = async ({ github, context, core }) => {
  const mode = process.env.MODE;
  if (!["preview", "plan", "apply", "destructive"].includes(mode)) throw new Error("Invalid execution mode");
  if (context.ref !== "refs/heads/main" || process.env.GITHUB_REF_PROTECTED !== "true") {
    throw new Error("Run this workflow from protected main");
  }
  if (!["push", "workflow_dispatch"].includes(context.eventName)) throw new Error("Unsupported event");

  const { revision, base, marker } = mode === "preview"
    ? await verifyPreview(github, context)
    : await verifyMain(github, context, mode);
  if (base && !sha.test(base)) throw new Error("Expected a full base SHA");
  if (marker) core.setOutput("marker", marker);
  core.setOutput("revision", revision);
  core.setOutput("base", base || "");
};
