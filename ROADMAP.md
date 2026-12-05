# Roadmap

Goal: the SyteLine MCP server any SyteLine site would pick: on-prem or cloud, each user acting as themselves, safe to hand write access to, and easy to install.

Status key: `[x]` done on this branch, `[ ]` to do.

## 1. Identity and access

- [x] HTTP transport (Streamable HTTP, 2026-07-28 and 2025 clients) next to stdio
- [x] Per-user SyteLine identity over HTTP: bearer pass-through (ION API / API Gateway) and per-user SyteLine sign-in (on-prem)
- [x] Service mode over HTTP protected by an API key, for unattended jobs
- [x] Host and Origin checks; refuse non-TLS binds off localhost unless told to
- [x] OAuth resource-server mode: validate IdP tokens (JWKS discovery, issuer, audience, expiry), publish protected-resource metadata, map roles to profiles, reach SyteLine by token exchange (RFC 8693 / Entra on-behalf-of) or a shared service session (tested live with a local IdP; checked against the MCP 2026-07-28 authorization spec, which forbids token passthrough)
- [ ] Register behind Infor API Gateway as a Non-Infor suite MCP server and test from Claude Desktop and an Infor GenAI agent (needs an Infor OS tenant; the on-prem sandbox has none)
- [ ] Test `oauth` mode with a real identity provider (Entra ID or Okta) and Claude's OAuth flow

## 2. Guardrails

- [x] Access policy: allow and deny lists for IDOs, write IDOs, methods and events (wildcards)
- [x] Cap rows per write call
- [x] Role profiles (read-only, customer service, planner, admin) as presets of the policy
- [x] Audit log: one JSON line per tool call with user, tool, redacted arguments, outcome, approval and timing
- [x] Hide sensitive properties (e.g. cost) per profile: dropped from requests and results, refused in filters, sorts and writes (tested live)
- [x] Read-only by default; writes need a profile (v2.2.0)
- [x] Security IDOs (SLUserNames, PortalUserNames, ESBSecurity*...) always denied, password, secret and token fields always hidden (found readable in the 2026-12-04 review)
- [x] Personal and bank data (SSN, birth date, salary, payroll, direct deposit, card and bank account numbers) refused and hidden in every profile unless `SYTELINE_ALLOW_PERSONAL_DATA=true`; found readable on the sandbox, lists checked against the Solution SDK's privacy utility (v2.5.0)
- [x] Cost mask covers SyteLine's cost buckets (AsmMatl, CgsTotal*, Der*Extended), and a dropped field is reported, not silently left out
- [x] Throttle and log failed HTTP sign-ins; warn when signed in as sa
- SyteLine allows one session per user, so service mode serves callers in turn; per-user sign-in is the answer for teams
- [x] Leave out method and event tools a profile can't use
- [x] Token exchange marked experimental; exchanged tokens sent as Bearer

## 3. Business-level tools

- [x] `syteline_order_status`: a customer's or order's open lines, late lines and what has shipped
- [x] `syteline_stock_check`: an item's stock by warehouse, open demand and open supply, with a coverage answer
- [x] `syteline_late_orders`: past-due open lines across customers, grouped by item and customer
- [x] Keep the generic tools for anything else
- [x] `syteline_customer_credit`: credit limit and hold, AR balance and aging (matches SyteLine's own outstanding AR), open orders, exposure (v2.4.0)
- [x] `syteline_late_purchase_orders`: late PO lines to expedite, ranked by what they hold up (v2.4.0)
- [x] `syteline_job_status`: job progress, current operation, material shortages, WIP; or a list of open or late jobs (v2.4.0)
- [x] `syteline_shipment_tracking`: shipments by order, PO, shipment ID or customer, with carrier and tracking (v2.4.0)
- [x] Send requests on one SyteLine session one at a time (Mongoose deletes a session that gets overlapping requests, found live) and sign in again when SyteLine ends a session

## 4. Packaging and reach

- [x] Dockerfile for the HTTP server (built and run live against the sandbox)
- [x] Desktop extension bundle (.mcpb) for one-click Claude Desktop install (`npm run bundle`, validated, run live)
- [x] Release workflow: tag, test, .mcpb on a GitHub release, npm with provenance, MCP registry (v2.3.0)
- [ ] Publish to npm (needs Jason's npm account: add the NPM_TOKEN secret and push a tag)
- [x] MCP registry `server.json` (validated against the 2025-12-11 schema)
- [ ] Publish to the MCP registry after npm; fix the outdated LobeHub listing
- [x] README: install paths, client setup (Claude Desktop, Claude Code, claude.ai connector, Cursor, VS Code), hardening guide

## 5. Proof

- [ ] Least-privilege demo user in the sandbox; rerun the showcase without `sa` (blocked: the sandbox has no license to assign a module to a new user, tried 2026-12-03; the user was created, refused at sign-in, and removed)
- [x] Clear error when SyteLine refuses an unlicensed or disabled user
- [ ] Live tests for every new feature against the sandbox
- [x] Evaluation set: business questions and policy checks with a recorded baseline (`npm run eval`)
- [x] Update the showcase page with business tools, per-user sign-in, hidden fields and the audit log
