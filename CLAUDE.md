# Uptopflow Lifecycle Engine — Project Bible

## Overview

Uptopflow is a high-precision AI pipeline that helps government contractors
automate the most time-consuming parts of the business development workflow:

1. **RFP ingestion** — Parse PDFs (often 100+ pages) into structured data
2. **Requirements extraction** — Identify every SHALL/SHOULD/MAY obligation
3. **Compliance analysis** — Map requirements against company capabilities
4. **Go/No-Go scoring** — Produce a data-driven bid decision with rationale
5. **Past performance matching** — Surface relevant prior wins to strengthen proposals

The system is designed for precision, auditability, and speed. Every output
is validated by a Zod schema. No hallucinations reach the dashboard unchecked.

---

## Tech Stack

| Layer | Technology | Purpose |
|---|---|---|
| Monorepo | pnpm workspaces | Unified dependency management |
| Language | TypeScript 5 (strict, ESM) | Type safety across all packages |
| Dashboard | React 18 + Vite | RFP upload, results display |
| API server | Express 4 + Node 20 | REST orchestration layer |
| PDF parsing | LlamaParse REST API | High-fidelity markdown + page images |
| AI extraction | Claude claude-haiku-4-5 / claude-sonnet-4-6 | Requirements extraction & scoring |
| Embeddings | Google Gemini text-embedding-004 | Semantic similarity vectors |
| Vector store | Pinecone | Past performance retrieval |
| Schema validation | Zod 3 | Runtime type safety on all AI outputs |

**No Python. Ever. All services are TypeScript/Node.**

---

## Repository Structure

```
uptopflow-lifecycle-engine/
├── apps/
│   ├── dashboard/          React + Vite frontend
│   │   └── src/
│   │       ├── components/ UI components (one folder per component)
│   │       ├── pages/      Route-level page components
│   │       ├── hooks/      Custom React hooks
│   │       └── lib/
│   │           └── api.ts  Typed API client (fetch wrapper)
│   └── api/                Express REST API
│       └── src/
│           ├── routes/     One file per resource (ingest, extract, match, score)
│           └── index.ts    Server bootstrap
├── packages/
│   └── core/               Shared business logic (no framework deps)
│       └── src/
│           ├── schemas/    Zod schemas — source of truth for all data shapes
│           ├── services/   AI service implementations (Week 1+)
│           ├── prompts/    Claude prompt templates (Week 1+)
│           └── index.ts    Public exports + Week 1 build plan
├── data/
│   ├── company-profile.json  Company capabilities, certs, NAICS, past bids
│   └── page-images/          PDF page renders (gitignored large files)
└── tests/                  Integration tests
```

---

## Architecture Decisions

### Zod Schemas as Source of Truth
All AI outputs are parsed through Zod schemas before touching any other
code. If Claude returns malformed JSON, the request fails loudly — never
silently. Schemas live in `packages/core/src/schemas/` and are imported
by both the API (validation) and the dashboard (types).

### ESM Everywhere
All packages use `"type": "module"`. No CommonJS. Import paths in compiled
output use `.js` extensions (TypeScript ESM convention). This avoids
dual-module hazards and keeps the toolchain consistent.

### Model Selection Strategy
- **Claude Haiku** (`claude-haiku-4-5`): bulk extraction passes (speed + cost)
- **Claude Sonnet** (`claude-sonnet-4-6`): Go/No-Go scoring, ambiguous requirements
  (quality required)
- Never use a more expensive model where a cheaper one suffices

### No Python
The original impulse to use Python for ML tasks is rejected. Gemini embeddings
and Pinecone are fully accessible via their REST APIs / JS SDKs. Keeping
everything in TypeScript eliminates polyglot complexity, shared-type drift,
and deployment surface area.

### Workspace Dependency Graph
```
apps/dashboard  ──depends on──▶  packages/core
apps/api        ──depends on──▶  packages/core
packages/core   ──depends on──▶  (external: zod, anthropic, pinecone)
```

---

## Data Shapes (Zod Schemas)

### RequirementType (`packages/core/src/schemas/requirement.schema.ts`)
```typescript
{
  requirement_id:   string   // e.g. "REQ-001"
  requirement_text: string   // verbatim from RFP
  compliance_logic: string   // SHALL | SHOULD | MAY + rationale
  page_reference:   string   // "Page 14, Section 3.2"
  image_url:        string | null  // path to page render
}
```

### ProfileType (`packages/core/src/schemas/profile.schema.ts`)
```typescript
{
  company_name:    string
  certifications:  string[]     // e.g. ["8(a)", "SDVOSB", "ISO 9001"]
  naics_codes:     string[]     // e.g. ["541511", "541512"]
  cape_summary:    string       // free-text capabilities statement
  past_bids:       PastBidType[]
}

PastBidType: {
  bid_id:         string
  rfp_title:      string
  outcome:        "WIN" | "LOSS"
  contract_value: number        // USD
  naics:          string
  summary:        string        // used for embedding
}
```

### GoNoGoType (`packages/core/src/schemas/gonogo.schema.ts`)
```typescript
{
  job_id:                    string
  rfp_title:                 string
  overall_score:             number    // 0–100
  recommendation:            "GO" | "CONDITIONAL" | "NO-GO"
  capability_matches:        string[]
  gaps:                      GapType[]
  past_performance_matches:  string[]  // bid_ids
  compliance_summary: {
    shall_count:        number
    should_count:       number
    may_count:          number
    flagged_for_review: number
  }
}

GapType: {
  requirement_id:   string
  requirement_text: string
  gap_reason:       string
  severity:         "HIGH" | "MEDIUM" | "LOW"
}
```

---

## Environment Variables

| Variable | Used By | Purpose |
|---|---|---|
| `LLAMA_PARSE_API_KEY` | api/ingest | PDF parsing REST API |
| `ANTHROPIC_API_KEY` | core/services | Claude extraction + scoring |
| `GEMINI_API_KEY` | core/services | Text embeddings |
| `PINECONE_API_KEY` | core/services | Vector upsert + query |
| `PINECONE_INDEX_NAME` | core/services | Target Pinecone index |
| `PINECONE_ENVIRONMENT` | core/services | Pinecone region/env |
| `PORT` | apps/api | Express listen port (default 3001) |
| `VITE_API_BASE_URL` | apps/dashboard | API base URL for fetch client |

`.env` is gitignored. Copy `.env.example` and fill in real keys.

---

## Scoring Rubric (Go/No-Go)

| Dimension | Weight | What Claude evaluates |
|---|---|---|
| Capability alignment | 40 pts | Does cape_summary cover RFP requirements? |
| Past performance relevance | 30 pts | How many matched WIN bids? How similar? |
| Compliance coverage | 20 pts | Are all SHALL requirements addressable? |
| Certification / NAICS match | 10 pts | Do company certs + codes match RFP? |

**Thresholds:**
- ≥ 75 → **GO** — bid with confidence
- 50–74 → **CONDITIONAL** — bid with identified gaps addressed
- < 50 → **NO-GO** — do not bid, document rationale

---

## Week 1 Build Sessions

See `packages/core/src/index.ts` for the full phased session plan.

| Session | Focus | Primary Service |
|---|---|---|
| 1 | PDF ingestion + page images | `ingest.service.ts`, `imageExtract.service.ts` |
| 2 | Requirements extraction | `extraction.service.ts` + Claude Haiku |
| 3 | Embeddings + matching | `embeddings.service.ts`, `matching.service.ts` |
| 4 | Go/No-Go scoring | `scoring.service.ts` + Claude Sonnet |

---

## Hard Rules

- No `any` types. TypeScript strict mode is non-negotiable.
- No Python. No exceptions.
- `.env` must never be committed. Enforced in `.gitignore`.
- All AI responses validated by Zod before use.
- Every `package.json` must have a `name` field with the
  `@uptopflow-lifecycle-engine/` namespace.
- Services go in `packages/core`. Routes go in `apps/api`.
  The dashboard never calls AI APIs directly.
## Pinecone Namespace Strategy
- namespace: "capabilities"     → NAICS codes + capabilities
- namespace: "cape"             → CAPE statements
- namespace: "past-bids"        → past bid documents (WIN/LOSS labeled)
- namespace: "rfp-requirements" → extracted requirements per jobId
Never cross-query namespaces without explicit service-layer logic.

## Visual Traceability Pipeline
Every requirement must link to a source page image.
- pdf2pic renders every PDF page to PNG at 150 DPI on upload
- Images stored at /data/page-images/{jobId}/page-{NNN}.png
- Storage layer abstracted behind storage-service.ts interface
- TEXT_MODE: markdown only (no tables/images detected)
- VISION_MODE: markdown + base64 PNG passed to Claude vision
- Detection: if markdown contains "| " or "![" → VISION_MODE
- image_url appended to each requirement post-extraction

## UI Views (Dashboard)
1. Upload — drag-and-drop PDF, pipeline status stepper
2. Main Dashboard — split view: Go/No-Go score LEFT, 
   Requirements table RIGHT (both equally prominent)
3. Requirements — full table, inline row expand shows 
   source page image lazy-loaded below the row
4. Gap Analysis — full gap list with severity badges, CSV export
5. Past Performance — semantic search against Pinecone past-bids
6. Company Profile — input capabilities, CAPE, past bids,
   certifications, NAICS codes. Re-embed button.

## Score Thresholds
75+   → GO
50-74 → CONDITIONAL  
<50   → NO-GO
