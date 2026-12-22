# Glossary

- **job**: the small object the Worker dispatches, built by `pick` in `worker/index.js`. The reviewer decides from it and the loaded config alone.
- **owner**: the single login in `REVIEWBOT_POLICY` that may issue `/review`.
- **allowed author**: a login whose PRs get reviewed automatically.
- **forced review**: one requested with `/review`. It skips the author list but not the already-reviewed check, because a second read of an unchanged head says nothing new.
- **ref**: the Worker's anonymous handle for a repo, an HMAC of the full name keyed by the webhook secret. It is the only name for a repo that reaches the public Actions log.
- **marker**: the `<!-- review-bot head=SHA -->` comment in each review body. It stops the bot reviewing the same head commit twice.
- **stray comment**: a model comment whose path or line is not in the diff. It is listed in the review body under "Other notes".
- **dropped comment**: a model comment the audit in `src/verify.js` rejected. It is listed with the reason in a folded section of the review body, and it never affects the verdict.
- **sync PR**: a PR whose head is a merge commit on a `sync_branch_prefixes` branch. Its second parent is the upstream commit, and `src/sync.js` cuts the diff down to the fork's own changes on top of it.
- **settled**: a bot review thread whose latest bot reply carries the `<!-- review-bot settled -->` marker. The concern is dropped from future reviews. Once every thread from one review is settled, that review's `REQUEST_CHANGES` is lifted.
- **held**: a review posted as a comment because earlier threads were still open. Its `<!-- review-bot held=IDS -->` marker names those threads, and it is lifted once they settle. When its own findings also held it, the marker ends in ` own`, and the threads it started must settle too.
