# GitHub Issues

Publish issues and specs in this fork. All issues are public. Keep private operational details, credentials and personal data out of tickets. Follow the project's security reporting policy for sensitive reports.

## Select the repository

Resolve the owner and repository from `origin` in the project checkout. Verify the result before writing. Stop if the remote is missing or points to the upstream project.

```sh
git remote -v
repo=$(gh repo view "$(git remote get-url origin)" --json nameWithOwner --jq .nameWithOwner)
printf '%s\n' "$repo"
```

Pass `-R "$repo"` to `gh issue` and `gh label`. Use `repos/$repo/` in API paths. After a repository rename, update `origin` and resolve the name again.

## Working with issues

- Publish with `gh issue create -R "$repo" --title "..." --body-file -`. Pass Markdown on stdin.
- Fetch with `gh issue view "$number" -R "$repo" --json number,title,body,labels,comments`.
- List with `gh issue list -R "$repo" --state open --json number,title,body,labels,comments`. Filter with `--label` or `--state`.
- Comment with `gh issue comment "$number" -R "$repo" --body-file -`.
- Change labels with `gh issue edit "$number" -R "$repo" --add-label "$new" --remove-label "$old"`.
- Close with `gh issue close "$number" -R "$repo" --comment "..."`.

## Dependencies and wayfinding

Use `--parent "$parent"` on creation. Link an existing child with `gh issue edit "$parent" -R "$repo" --add-sub-issue "$child"`. If unavailable, put `Part of #<parent>` in the child and link it from the parent.

Use GitHub issue dependencies for blockers. Resolve the blocker's database ID from the issue number and link it to the child.

```sh
blocker_id=$(gh api "repos/$repo/issues/$blocker" --jq .id)
gh api --method POST "repos/$repo/issues/$child/dependencies/blocked_by" -F issue_id="$blocker_id"
```

If dependencies are unavailable, list `Blocked by: #<number>` in the child.

For `/wayfinder`, keep a `wayfinder:map` issue with notes, decisions and open questions. Label children `wayfinder:<type>` using `research`, `prototype`, `grilling` or `task`. Claim the first open, unassigned child in map order with no open blockers using `gh issue edit "$number" -R "$repo" --add-assignee @me`. Record the result, close the child and link the decision from the map.

## Pull requests as a triage surface

**PRs as a request surface: no.**
