PRD — Futureworx “AI Voice Receptionist” (Contractors)
1) Summary

Build a production-ready voice receptionist for home-services contractors (roofing, gutters, etc.). Callers dial a client’s existing number; an AI receptionist answers, qualifies, books, and routes. Context is injected per call using Twilio → Vapi Assistant → Node server. We keep one reusable assistant and swap “hats” with variables.

Hosting: Node.js/Express on Fly.io

Telephony/Voice: Twilio numbers imported into Vapi; voice handled by Vapi

Data: Airtable base for client config + leads

Calendar (later): Google Calendar OAuth (user-side, not service account)

2) Goals & Success Criteria

Primary goals

Answer every call with low latency, natural voice, and consistent behavior.

Qualify caller (name, phone, address, job type), create a lead in Airtable, optionally book a window.

Per-client behavior (voice, hours, service areas, owner handoff) via variableValues injected at call start.

Success criteria

First audio within ≤ 1.5s average; call connection ≥ 99.5%.

≥ 95% of calls produce structured leads in Airtable with required fields.

Handoff/transfer accuracy ≥ 98% when out of hours or zip not served.

< 1% “confused/identity” errors (e.g., misnaming caller or self).

3) Users & Personas

Callers: Homeowners requesting service.

Client Owners/Dispatch: Contractor staff who get booked jobs and missed-call alerts.

Ops/Admin: Our team managing assistant behavior, client configs, and tracking metrics.

4) High-Level Architecture
[Caller]
   │
   ▼
[Twilio number (imported into Vapi)] → [Vapi Assistant]
                                        │
                           (tool: request-start, blocking)
                                        │
                                        ▼
                              [Node/Express server]
                      (fetches Airtable client context)
                                        │
                                  return JSON
                                        │
                                        ▼
                              [Vapi Assistant runtime]
                             (prompt uses {{variableValues.*}})
                                        │
                   ┌─────────── booking / lead upsert ───────────┐
                   ▼                                             ▼
             [Google Calendar]*                            [Airtable]


* Calendar is optional by tier/phase.

Important: We do not use POST /call (outbound). We import Twilio numbers into Vapi and attach them to the assistant. The assistant triggers a tool with a request-start (blocking) message to fetch per-call context from our server, which returns variableValues.

5) Data Model (Airtable)

Table: Clients

Airtable Record ID (auto)

client_id (text; stable slug e.g., summit-roofing-co)

Business Name

Primary Contact

Front Door DIDs (comma/E.164 list; includes Twilio number imported to Vapi)

Business Phone

Business Email

Service ZIPS (comma list, e.g., 10001, 34237)

Business Hours (free text or structured later)

Voice (style tag, e.g., “friendly, concise”)

Booking Style (enum: “Windows”, “Exact”, “Callback”)

Windows (e.g., Mon-Fri 9-12, 1-4)

Calendar ID (Google Calendar)

Owner Phone (E.164, for transfer/alerts)

Notes (free text)

Taxonomy (derived list of services; default from system list)

Status (Active/Paused)

Lead Count (computed)

Last Lead Date (computed)

Table: Leads (created per call)

client_id

Caller Name

Caller Number

Address

Job Type

Notes

Call SID / Vapi call id

Created At

6) Server (Node/Express)

Environment (.env / Fly secrets)

PORT=8080
TZ=America/New_York

# Twilio (only if we directly hit Twilio for SMS/owner alerts etc.)
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_FROM_NUMBER=

# Airtable
AIRTABLE_API_KEY=
AIRTABLE_BASE_ID=

# Google OAuth (later)
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=

# Vapi (API only; no /call used for inbound)
VAPI_API_KEY=

# App
APP_SECRET= (64-hex recommended)


Bootstrapping env (ESM)

import 'dotenv/config';


Context endpoint (used by Vapi tool)

Method: POST

Path: /vapi/context

Auth: Authorization: Bearer <APP_SECRET>

Body (from Vapi):

{
  "to": "+1XXXXXXXXXX",
  "from": "+1YYYYYYYYYY",
  "callId": "vapi-call-id",
  "metadata": { "twilioCallSid": "..." }
}


Server logic:

Find client by DID (to) in Airtable.

Build variableValues map.

Return JSON contract:

{
  "variableValues": {
    "business_name": "Summit Roofing Co.",
    "voice": "friendly, concise",
    "service_zips": "10001, 34237",
    "booking_style": "windows",
    "windows": "Mon-Fri 9-12, 1-4",
    "calendar_id": "primary-or-google-id",
    "owner_phone": "+15551234567",
    "business_hours": "Mon–Fri 8–6",
    "notes": "Preferred shingle supplier GAF",
    "taxonomy": "roof repair, leak detection, gutter cleaning"
  },
  "metadata": { "client_id": "summit-roofing-co" }
}


(Optional) Tool endpoints

/tool/lead.create (POST) — upsert lead to Airtable.

/tool/calendar.findSlots (POST) — read Google Calendar.

/tool/calendar.createEvent (POST) — create event.

All tool routes require the same Authorization: Bearer <APP_SECRET>.

7) Vapi Configuration
7.1 Phone numbers

Import client’s Twilio number into Vapi.

Attach number to the single shared Assistant.

7.2 Tools

Tool name: fetch-context (apiRequest)

URL: POST https://<your-server>/vapi/context

Headers: Authorization: Bearer {{secrets.APP_SECRET}}, Content-Type: application/json

Request body schema:

{ "to": "string", "from": "string", "callId": "string", "metadata": {} }


Messages: Add request-start message with Blocking = ON.
This guarantees the tool runs before the first assistant utterance.

(Later) lead.create, calendar.findSlots, calendar.createEvent as separate tools.

7.3 Prompt (uses Liquid-style variables)

Use a clear system prompt with variables; example snippet (already aligned with your variable names):

You are {{business_name}}’s friendly, concise phone receptionist.

Business hours: {{business_hours}}
Service ZIPs: {{service_zips}}
Owner phone for warm transfer: {{owner_phone}}
Booking style: {{booking_style}}
Windows: {{windows}}
Notes: {{notes}}
Taxonomy/services: {{taxonomy}}

Rules:
- Greet naturally; never call the caller by a random name unless they provide it.
- Confirm ZIP is within service_zips; if not, politely decline.
- Always capture: full name, callback number, address, job type, best time.
- If booking_style == "windows", offer available windows.
- If urgent leak keywords → escalate via transfer to owner_phone.
- Summarize and confirm before ending. Create a lead via tool if configured.

8) Call Flow (Inbound)

Caller dials client’s Twilio number (already imported to Vapi).

Vapi assistant auto-runs fetch-context tool (request-start, blocking).

Our server returns variableValues for that DID/client.

Assistant speaks the first line using the right voice and rules.

Assistant captures details; optionally calls tools:

lead.create → Airtable

calendar.* → Google

Transfer to owner_phone if escalation.

Call ends; artifacts (recording/transcript) saved per assistant plan.

9) Features by Tier
CORE (MVP)

Inbound answering with natural voice (Vapi voice of choice).

Per-call context via fetch-context.

Lead capture and Airtable upsert.

ZIP eligibility & hours gating.

Simple escalation: transfer to owner_phone or voicemail.

Basic analytics: calls, leads, answer rate, avg duration (Vapi artifacts + Airtable stats).

SMS/email owner notifications (via Twilio/SendGrid) on new lead or missed call.

SCALE

Calendar read/booking (Google) with windows.

Multi-location / multi-brand routing by DID or menu.

Multi-language (en/es) auto-detection.

Reputation loop: send post-job review text (delayed SMS).

Spam/robocall filtering heuristics.

Admin console (lightweight) for client toggles (Active/Paused, hours, windows).

Call summaries & structured outcomes into Airtable (scorecard basic).

PLATINUM

Advanced analytics dashboard (Langfuse or custom): CSAT proxy, interruption counts, success outcomes.

Smart retry/callback for missed calls with compliance guardrails.

Payments intake (deposit link via Stripe SMS).

CRM integrations (Jobber/ServiceTitan, as feasible).

SLA: 99.9% availability, priority incident response, dedicated static IPs if needed.

Add-ons / Extras

Custom voices & brand style guides.

Whisper numbers for campaign tracking.

Call whisper/barge/monitor for owners.

Geo-routing by caller number or address.

Seasonal scripts (storm events, promos).

10) Non-Functional Requirements

Latency: First audio ≤ 1.5s average; tool round-trip ≤ 350ms p95 from Vapi→server.

Reliability: Assistant retries context fetch once on 5xx; fallback to generic prompt with minimal info.

Security: All tool endpoints require Authorization: Bearer <APP_SECRET>. No PII in logs. HTTPS only.

Compliance: Recording consent line configurable by market; opt-out honored.

Scalability: Horizontally scale Node on Fly.io; Vapi handles media scale; Airtable rate limits respected with backoff.

11) Error Handling & Fallbacks

If fetch-context fails → use a generic safe prompt (no client-specific claims), capture lead, notify ops.

If Airtable upsert fails → queue in memory and retry (with exponential backoff); alert ops if > 3 retries.

If calendar tool fails → offer callback window, create lead, notify owner.

On voice transport error → brief apology + hangup; log artifact link.

12) Metrics & Observability

Per client: calls answered, leads created, booking rate, average handle time, transfers, after-hours calls.

Quality: interruption counts, first response latency, false negatives on ZIP/hours, abandon rate.

Pipelines: tool success rate, Airtable upsert latency, calendar success rate.

13) Testing Plan

Unit tests for: Airtable client lookup, variable map builder, lead upsert, auth middleware.

Integration tests: Vapi tool → server → Airtable happy path, and each failure mode.

Staging number that points to sandbox assistant; seeded Airtable “dummy clients”.

Call QA scripts: out-of-hours, OOS ZIP, escalation keywords, calendar full, no-context fallback.

14) Deployment & Ops

Infra: Fly.io app with rolling deploys; health checks on /healthz.

Secrets: Managed via fly secrets set ....

Logs: Ship server logs + Vapi call artifacts links; alerting on 5xx spikes and tool-timeout spikes.

Backups: Airtable data is source of truth for leads; export weekly. Environment vars versioned in 1Password/Pass.

15) Risks & Mitigations

Voice weirdness (identity/name mistakes): Explicit prompt rules; disable hallucinated names; do not assume caller name.

Rate limits (Airtable/Google): Batch + backoff; cache client context for 60s.

Number import / provider limits: Prefer inbound via Vapi-attached numbers; avoid /call outbound for production.

PII & compliance: Redact logs, configurable recording consent, geo-based toggles.

16) Work Breakdown (Incremental)

Phase 1 (Core)

Server: /vapi/context, Airtable client lookup, variable map.

Vapi: fetch-context tool (request-start, blocking); attach number to assistant.

Prompt: production template with variables.

Lead upsert tool + Airtable “Leads” table.

Basic SMS/email owner alert.

QA + staging → prod.

Phase 2 (Scale)

Calendar tools (findSlots/createEvent) + windows logic.

Multi-brand DID routing; language support.

Review loop SMS; spam filter.

Simple admin toggles.

Phase 3 (Platinum)

Analytics dashboard; CSAT proxy.

Smart callbacks; Stripe deposits.

CRM integrations.

17) API Contracts (Quick Reference)

POST /vapi/context

Headers: Authorization: Bearer <APP_SECRET>

Body:

{ "to": "+1...", "from": "+1...", "callId": "..." }


Response:

{
  "variableValues": {
    "business_name": "string",
    "voice": "string",
    "service_zips": "string",
    "booking_style": "windows|exact|callback",
    "windows": "string",
    "calendar_id": "string",
    "owner_phone": "+1...",
    "business_hours": "string",
    "notes": "string",
    "taxonomy": "string"
  },
  "metadata": { "client_id": "string" }
}


POST /tool/lead.create

{
  "client_id":"summit-roofing-co",
  "caller_name":"John Doe",
  "caller_number":"+1...",
  "address":"123 Main St",
  "job_type":"Leak",
  "notes":""
}


→ 200 { "ok": true, "lead_id": "recXXXXXXXX" }

18) Copy & Tone Guidelines

“Friendly, concise, human.”

Never presume caller’s name; ask gently once.

Confirm service area & hours early; offer alternatives.

Summarize before ending; give assurance (“We’ve got you on the schedule”).

19) Acronym Glossary

DID: Direct Inward Dial (phone number).

Vapi: Voice AI platform handling telephony/media.

TwiML: Twilio Markup Language (not used when inbound via Vapi).

MVP: Minimum Viable Product.

PII: Personally Identifiable Information.

SLA: Service Level Agreement.

20) Pricing/Packaging (Draft)

Core: inbound receptionist, Airtable leads, owner alerts.

Scale: + calendar booking, multi-brand, reviews loop, language, spam filter.

Platinum: + advanced analytics, smart callbacks, payments, CRM integrations, higher SLA.

Add-ons: custom voice, whisper/monitor, geo-routing, seasonal scripts.