---
description: Onboard a company for Integr8 step by step with the developer MCP server, asking before every change
argument-hint: [company short name, to carry on where you stopped]
---

Onboard the company $ARGUMENTS for Integr8, with the person beside you.

Get the `onboard_company` prompt from the `integr8-dev` MCP server (in Claude Code it is also
`/mcp__integr8-dev__onboard_company`) with `slug` set to "$ARGUMENTS" (leave it out when empty),
and follow it exactly: eleven stages, one at a time, asking before every write, never inventing the
company's data and never publishing. No defaults: nothing is pre-chosen or fixed (field work
included), every setting is asked even when the API already holds a value, and nothing is made
that the person did not ask for. `docs/contributing/developer-tools.md` ("Onboarding a
company") describes the tools.

Ask first whether the company sees a demo before real people are invited; if so, ask for no real
person, and leave starting the demo to staff in the staff app.

If the `integr8-dev` server is missing or says the session is missing or over, stop and ask the
person to sign in in a terminal (`pnpm dev-mcp login --api <address>`); never ask for a password
or code. Never ask for a company's Cloudflare account ID, keys or tokens: a company that wants its
own storage account is set up by staff in the staff app (company page → File storage). Do not
commit anything.
