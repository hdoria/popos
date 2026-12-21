# Manual review of the team wiki

The review reads the [shared wiki pages](postgres-wiki.md) on the installation's server. It runs on demand. It does not send content to a model, read source files, propose edits or change a page.

| Method | Who can call it | Result |
| --- | --- | --- |
| `wikiReview()` | Any current member, administrator or owner | Time of the last completed review and its open findings. The time is absent before the first review. |
| `wikiRunReview()` | Administrator or owner | Replaces the previous review, even if the new review finds nothing. |
| `wikiDismissFinding({ id })` | Administrator or owner | Hides that finding for everyone. A stale or already dismissed id has no effect. |

## What the review finds

- **Broken link.** A link such as `[[Budget]]` points to a page that does not exist. Links to the same page are grouped using the wiki's page key.
- **Missing page.** At least three distinct pages mention a capitalized name without a page. The check skips names in headings, code and links, the owner's name, and targets already listed as broken links.
- **Unlinked pages.** In a wiki with four or more pages, one finding lists the pages with no incoming link from another page. A self-link does not count.
- **Long history.** A single history or progress section contains at least eight bullet entries. Several shorter sections do not add up to a finding.

Dismissing a broken link or missing page lasts until a review no longer finds that issue. If the problem then returns, the next review lists it again. A dismissal for unlinked pages expires when the group changes. Dismissals for long histories persist. These rules cover the checks that work without a model. There is no scheduled review, comparison of facts or suggested rewrite.

## Persistence and events

[Migration 0032](../db/migrations/0032_wiki_review.sql) stores the review time in `wiki_review_state` and findings in `wiki_findings`. Each finding has an id for the current review and a key for recognizing the same issue across reviews. The wiki overview counts open findings. Edits to pages take effect in the next review.

[PostgresWikiReview](../src/core/postgres/wiki-review.ts) reuses the wiki's transactions and lock order. It checks the caller's current role and reads pages in batches under the same lock that protects edits. The new time, findings and expired dismissals commit together. Reads see the last completed review with `running: false`. The manual check completes within the call. [The server](../src/server/postgres-wiki-review.ts) then publishes one `wiki` event to all open pages. A refusal, rollback or dismissal that changes nothing sends no event.

## Verification

Run the rule and reference tests with `npm test -- test/postgres-wiki-review-rules.test.ts test/wiki-review.test.ts`. The PostgreSQL proof uses two disposable installations and checks current roles, concurrent calls, events, rollback, reconnection, dismissal lifetimes and isolation.

```sh
POSTGRES_PROOF=1 npm test -- test/postgres-wiki-review.test.ts test/postgres-drizzle-schema.test.ts
```
