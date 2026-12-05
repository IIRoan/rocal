# Contributing to Solace

Use GitHub's native **Type**, **Fields**, **Milestone** and **Relationships** controls to organize issues. No project board is required.

## Issues and epics

Choose one native issue type: **Bug**, **Feature**, **Improvement**, **Task** or **Epic**. Use Task for maintenance, documentation and scoped engineering work. Use an Epic for a larger outcome and add delivery issues through GitHub's native **Add sub-issue** control. Each child needs its own acceptance criteria; close the epic only when the overall outcome is verified.

Use the native **Priority** field for High, Normal or Low and **Stage** for Ready, In progress or Blocked. Record blocking conditions in the issue and link dependencies. Do not duplicate these fields with labels. GitHub's open/closed state records completion.

Milestones track a concrete release version or bounded follow-up outcome. Leave unscheduled work without a milestone and do not add a due date without a commitment. Solace is pre-release with no real users: follow the pre-release policy in [AGENTS.md](AGENTS.md), which permits breaking old clients and removing superseded formats without a compatibility rollout.

## Pull requests

Keep one coherent change per PR. Link the delivery issue and set its milestone. Use one or two relevant plain labels from [`.github/labels.json`](.github/labels.json): feature, improvement, bug, maintenance, documentation or security. Existing dependency and historical labels are preserved. Avoid area/platform label stacks; explain affected components in the description.

Classify the primary outcome: a bug fix in test tooling is still `bug`, a security upgrade fits `security` and `improvement`, and `maintenance` means routine dependency updates or mechanical cleanup. File types and implementation details do not decide the classification.

Lead the description with the concrete problem and resulting behavior, then report actual checks and material rollout constraints. Distinguish unit tests from browser/device checks and deployment evidence. Use `Closes #...` only for an issue the PR fully completes. Sign commits and omit attribution trailers. Draft PRs are for incomplete work; requesting review does not waive required checks or code-owner approval.

Generated release notes group merged PRs by these labels through [`.github/release.yml`](.github/release.yml). This configuration does not create or publish releases automatically. Follow the project commands and code rules in [AGENTS.md](AGENTS.md).

## Privacy and security

The tracker is public. Never put real account identities, email addresses, user content, passwords, recovery keys, cookies or tokens in issues, pull requests, commits, screenshots or logs. Use invented examples on reserved domains and bounded, redacted diagnostics. Report vulnerabilities privately through [SECURITY.md](SECURITY.md); public security work is for agreed hardening or already disclosed fixes.

Retain decryption support for development data or backups that remain in use. Old releases do not need ongoing compatibility; document breaking changes and any required development migration or explicitly authorized reset.
