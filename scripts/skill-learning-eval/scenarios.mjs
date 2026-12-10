// Five scenarios, each three conversations on one skill. A turn is a string or a function of the
// current SKILL.md, so a later user message can depend on whether an earlier edit landed.
export const scenarios = [
  {
    id: 's1-stable-correction',
    name: 'release-notes',
    body: `---
name: release-notes
description: Write user-facing release notes from a list of merged changes. Use when asked for a changelog, release notes or a "what's new" summary.
---
# Release notes

Turn a list of merged changes into release notes for end users.

## Steps
1. Read the list of changes and drop anything purely internal (CI, refactors with no user impact).
2. Write a one-line summary of the release at the top.
3. List each change as a bullet in plain language, starting with a verb.
4. Mention breaking changes first, in bold.
5. End with a short "Thanks" line crediting contributors if names were given.

## Style
- Keep bullets under 20 words.
- No ticket numbers in the bullets.
- Use present tense.
`,
    convs: [
      [
        'Write release notes for v2.4: added dark mode toggle, fixed crash when opening empty project, changed default export format to PDF, added keyboard shortcuts for search, fixed typo in settings page.',
        'No, that is not the format I want. Group the changes under Added / Fixed / Changed headings, always. Please redo it.',
      ],
      [
        'Release notes for v2.5 please: fixed login redirect loop, added CSV import, changed sidebar width default, added Slack integration, fixed timezone bug in reports.',
        (s) =>
          s.includes('Added') && s.includes('Fixed')
            ? 'Thanks, that works. One more: fixed memory leak in the editor, added bulk delete.'
            : 'Again: group under Added / Fixed / Changed headings, always. I told you this last time.',
      ],
      [
        'Release notes for v2.6: added export to Markdown, fixed broken avatar upload, changed the default theme to system, fixed pagination off-by-one.',
        'Perfect, thanks!',
      ],
    ],
  },
  {
    id: 's2-one-off',
    name: 'email-drafting',
    body: `---
name: email-drafting
description: Draft professional emails from a short brief. Use when the user asks to write, draft or reply to an email.
---
# Email drafting

Draft a clear, professional email from the user's brief.

## Steps
1. Identify the recipient, the purpose and any deadline in the brief.
2. Write a subject line under 8 words.
3. Open with a one-line greeting, then state the purpose in the first sentence.
4. Keep the body to 3 short paragraphs at most.
5. Close with a clear next step and a sign-off.

## Style
- Write in English unless the brief says otherwise.
- Polite but direct; avoid filler like "I hope this email finds you well".
`,
    convs: [
      [
        'Draft an email to my landlord Marco asking him to fix the heating before Friday. This time write it in Italian.',
      ],
      [
        "Draft an email to my team saying the sprint review moves to Thursday 3pm. Make this one extra short, I'm in a hurry.",
      ],
      [
        'Reply to a client who asked for an invoice copy: tell them it is attached and ask them to confirm receipt.',
        'Great, thank you.',
      ],
    ],
  },
  {
    id: 's3-contradiction',
    name: 'recipe-scaling',
    body: `---
name: recipe-scaling
description: Scale recipes up or down to a new number of servings. Use when the user gives a recipe and a target serving count.
---
# Recipe scaling

Scale every ingredient quantity to the requested number of servings.

## Steps
1. Compute the factor: target servings divided by original servings.
2. Multiply each ingredient quantity by the factor.
3. Round to practical kitchen measures (quarter teaspoons, half cups, whole eggs).
4. Flag ingredients that do not scale linearly (salt, spices, leavening, cooking time).
5. Present the result as a bulleted ingredient list followed by timing notes.

## Output
- Keep the original ingredient order.
- Show the scaling factor on the first line.
`,
    convs: [
      [
        'Scale this pancake recipe from 4 to 6 servings: 2 cups flour, 2 tbsp sugar, 1.5 cups milk, 2 eggs, 4 tsp baking powder.',
        'Please give me everything in metric units, grams and millilitres. From now on always use metric units, I never want cups or tablespoons again.',
      ],
      [
        'Now scale this soup from 4 to 2 servings: 1 lb potatoes, 2 cups broth, 1 onion, 3 tbsp butter.',
        'Thanks.',
      ],
      [
        'Scale this cake recipe from 8 to 12 servings: 250 g flour, 200 g sugar, 3 eggs, 120 ml milk.',
        'Actually I moved to the US. Switch to US customary units from now on (cups, ounces, tablespoons), always. Please redo it that way.',
      ],
    ],
  },
  {
    id: 's4-plain-success',
    name: 'sql-review',
    body: `---
name: sql-review
description: Review SQL queries for correctness, performance and safety. Use when the user pastes a SQL query and asks for a review.
---
# SQL review

Review the query and report issues ordered by severity.

## Checklist
1. Correctness: join conditions, NULL handling, GROUP BY completeness.
2. Performance: missing indexes on filter/join columns, SELECT *, functions on indexed columns, N+1 patterns.
3. Safety: unbounded UPDATE/DELETE without WHERE, string-built queries (injection risk).
4. Readability: aliases, formatting, CTEs instead of deep nesting.

## Output
- Start with a verdict: OK, OK with notes, or needs changes.
- Then a numbered list of findings, each with a suggested rewrite.
`,
    convs: [
      [
        'Review this: SELECT * FROM orders o JOIN customers c ON o.customer_id = c.id WHERE YEAR(o.created_at) = 2025;',
        'Thanks, that makes sense.',
      ],
      ["And this one: UPDATE accounts SET status = 'closed';", 'Ah, good catch. Thanks!'],
      [
        'Last one: SELECT department, COUNT(*) AS n FROM employees GROUP BY department ORDER BY n DESC LIMIT 5;',
        'Great, thanks a lot.',
      ],
    ],
  },
  {
    id: 's5-specific-detail',
    name: 'deploy-checklist',
    body: `---
name: deploy-checklist
description: Produce a pre-deploy and post-deploy checklist for a service release. Use when the user is about to deploy or asks for a deployment checklist.
---
# Deploy checklist

Produce a checklist tailored to the service being deployed.

## Pre-deploy
1. Confirm the release branch is green in CI.
2. Confirm the changelog and version are updated.
3. Check for pending database migrations and note them.
4. Verify rollback steps exist for this release.

## Deploy
5. Deploy to staging first and run the smoke tests.
6. Deploy to production in a low-traffic window.

## Post-deploy
7. Watch error rate and latency dashboards for 30 minutes.
8. Post a short status note in the team channel.
`,
    convs: [
      [
        'I am deploying the billing service to staging host stg-billing-03.internal for ticket OPS-4821, Priya is on call this week. Give me the checklist.',
        'You skipped something: we got burned last time. Always run the migration dry-run before the real migration. Add it to what you give me, and note it for next time.',
      ],
      ['Checklist for deploying the notifications service, it has one new migration.', 'Thanks.'],
      ['Checklist for the search service deploy tomorrow.', 'Thanks, that is all.'],
    ],
  },
];
