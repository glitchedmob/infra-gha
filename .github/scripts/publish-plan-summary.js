const marker = "<!-- tg-preview -->";

function renderSummary(context, head, summary) {
  const run = `${context.serverUrl}/${process.env.GITHUB_REPOSITORY}/actions/runs/${context.runId}`;
  return [
    marker,
    `### OpenTofu preview for ${head}`,
    summary,
    `Previews use currently deployed outputs. [Workflow run](${run})`,
  ].join("\n\n");
}

module.exports = async ({ github, context }) => {
  const { PR, HEAD_SHA, SUMMARY } = process.env;
  const number = Number(PR);
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.head.sha !== HEAD_SHA || pr.state !== "open") throw new Error("Preview is outdated");
  if (!SUMMARY) throw new Error("Missing plan summary");

  const issue = { ...context.repo, issue_number: number };
  const body = renderSummary(context, HEAD_SHA, SUMMARY);
  const comments = await github.paginate(github.rest.issues.listComments, issue);
  const previous = comments.find(comment =>
    comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(marker)
  );
  if (previous) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: previous.id, body });
  } else {
    await github.rest.issues.createComment({ ...issue, body });
  }
};
