---
description: Change a company Integr8 already set up (test, in setup, demo, reopened or live), or take a demo live, one area at a time, asking before every change
argument-hint: [company short name, or leave it out to choose from the list]
---

Change the company $ARGUMENTS for Integr8, with the person beside you.

Get the `edit_company` prompt from the `integr8-dev` MCP server (in Claude Code it is also
`/mcp__integr8-dev__edit_company`) with `slug` set to "$ARGUMENTS" (leave it out when empty),
and follow it exactly: say which API you are connected to, list the companies it lets you reach,
read the chosen one, open the window in edit mode, then change one area at a time, asking before
every write and never inventing the company's data. No defaults: ask about every value
in the area being changed, and assume nothing (a value the company holds now is not an answer). `docs/contributing/developer-tools.md`
("Changing a company later") describes it.

A live company is reached for its setup only: never its people, website keys, app builds or
business records (the API refuses them), and every change reaches its people at once, so say
so before each one and keep form changes as drafts until the person says to publish.

A company in a demo is reached for its setup only too. When it is happy, the prompt's Go live
(`go_live`) deletes the demo's data and sign-ins, adds the real people the person names and
publishes: only the person confirms it, by typing the short name in the window.

If the `integr8-dev` server is missing or says the session is missing or over, stop and ask the
person to sign in in a terminal (`pnpm dev-mcp login --api <address>`, the local stack or the
cloud server); never ask for a password or code. Do not commit anything.
