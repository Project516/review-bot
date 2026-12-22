// Who the bot listens to, and which jobs get a review.
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const listed = (list, name) => (list ?? []).some((x) => same(x, name));

// trusted is true for the people whose words may reach the reviewer as answers.
export const trusted = (login, cfg) => same(login, cfg.owner) || listed(cfg.allowed_authors, login);

// Does this job get a review, and why. job comes from the Worker, cfg from loadConfig.
export function decide(job, cfg) {
  const skip = (reason) => ({ review: false, reason });

  if (!cfg.allowed_repo_owners?.length) return skip("no allowed_repo_owners; set the REVIEWBOT_POLICY secret");

  const repoOwner = job.repo?.split("/")[0];
  if (!listed(cfg.allowed_repo_owners, repoOwner)) return skip(`repo owner ${repoOwner} is not allowed`);

  if (job.event === "issue_comment") {
    if (!same(job.sender, cfg.owner)) return skip(`/review from ${job.sender}, only ${cfg.owner} may request one`);
    return { review: true, reason: `/review by ${job.sender}` };
  }

  if (job.event === "pull_request") {
    if (job.draft) return skip("draft PR, reviewed when marked ready");
    if (!listed(cfg.allowed_authors, job.author)) {
      return skip(`author ${job.author} is not on the list; ${cfg.owner} can comment /review to opt in`);
    }
    return { review: true, reason: `${job.action} by allowed author ${job.author}` };
  }

  if (job.event === "pull_request_review_comment") {
    if (!trusted(job.sender, cfg)) {
      return skip(`reply from ${job.sender} is not allowed`);
    }
    return { review: true, reply: true, reason: `reply from ${job.sender}` };
  }

  return skip(`unhandled event ${job.event}`);
}
