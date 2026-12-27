const reconciliation = "tg-reconciliation";
const targeted = "tg-targeted";

// The marker is uploaded before OpenTofu can write. Only a successful reconciliation is a checkpoint.
async function deploymentBase(github, context) {
  const { actions } = github.rest;
  const repo = context.repo;
  const { data: current } = await actions.getWorkflowRun({ ...repo, run_id: context.runId });
  const lists = await Promise.all([reconciliation, targeted].map(name =>
    github.paginate(actions.listArtifactsForRepo, { ...repo, name, per_page: 100 })
  ));

  const markers = lists.flat().sort((a, b) => b.id - a.id);
  for (const marker of markers) {
    const run = marker.workflow_run;
    if (!run) throw new Error("Cannot establish deployment marker provenance.");
    if (run.head_branch !== "main" || run.head_repository_id !== current.repository.id) continue;
    const { data: previous } = await actions.getWorkflowRun({ ...repo, run_id: run.id });
    if (previous.workflow_id !== current.workflow_id || !["push", "workflow_dispatch"].includes(previous.event)) continue;
    if (previous.conclusion !== "success") {
      throw new Error(`Check run ${run.id} for state recovery before manually reconciling all units.`);
    }
    if (marker.name === reconciliation) {
      if (marker.expired) break;
      return previous.head_sha;
    }
  }

  if (context.eventName === "workflow_dispatch" && process.env.BASE) return process.env.BASE;
  throw new Error("No deployment checkpoint. Manually reconcile all units or supply a verified base SHA.");
}

module.exports = { deploymentBase, reconciliation, targeted };
