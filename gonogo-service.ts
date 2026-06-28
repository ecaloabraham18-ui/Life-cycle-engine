import Anthropic from '@anthropic-ai/sdk';
import { GoNoGoSchema, type GoNoGoType } from '../schemas/gonogo.schema.js';
import type { RequirementType } from '../schemas/requirement.schema.js';
import { GONOGO_PROMPT_V1, GONOGO_USER_TEMPLATE } from '../prompts/gonogo.prompt.js';
import {
  fetchRequirementsByJob,
  semanticSearchBatch,
} from './embedding-service.js';
import { getProfile } from './profile-service.js';
import { analyzeAllGaps, type MatchContext } from './gap-analysis-service.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const MODEL = 'claude-sonnet-4-6';
const MAX_TOKENS = 16000;
const SEMANTIC_TOP_K = 5;
// Requirements whose best capability match score falls below this threshold
// are sent to gap analysis. Above it, the company profile covers the requirement.
const LOW_MATCH_THRESHOLD = 0.4;

// ─── Client (lazy singleton) ──────────────────────────────────────────────────

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (_client) return _client;
  _client = new Anthropic();
  return _client;
}

// ─── Score threshold enforcement ─────────────────────────────────────────────

function applyThreshold(score: number): 'GO' | 'CONDITIONAL' | 'NO-GO' {
  if (score >= 75) return 'GO';
  if (score >= 50) return 'CONDITIONAL';
  return 'NO-GO';
}

// ─── Compliance summary ───────────────────────────────────────────────────────

function buildComplianceSummary(requirements: RequirementType[]) {
  let shall_count = 0;
  let should_count = 0;
  let may_count = 0;
  let flagged_for_review = 0;

  for (const req of requirements) {
    const logic = req.compliance_logic.toUpperCase();
    if (logic.includes('SHALL')) shall_count++;
    else if (logic.includes('SHOULD')) should_count++;
    else if (logic.includes('MAY')) may_count++;

    if (req.requirement_id.startsWith('REVIEW-')) flagged_for_review++;
  }

  return { shall_count, should_count, may_count, flagged_for_review };
}

// ─── Main scoring function ────────────────────────────────────────────────────

/**
 * runGoNoGo — 8-step scoring pipeline for a given jobId.
 *
 * Step 1: Pull requirements from Pinecone "rfp-requirements" filtered by jobId
 * Step 2: Get company profile from profile-service
 * Step 3: Semantic search "capabilities" and "past-bids" per requirement
 * Step 4: Run gap-analysis-service.analyzeAllGaps
 * Step 5: Call Claude Sonnet with gonogo.prompt.ts
 * Step 6: Validate output against GoNoGoSchema
 * Step 7: Apply score thresholds (75+ → GO, 50-74 → CONDITIONAL, <50 → NO-GO)
 * Step 8: Return validated GoNoGoType
 */
export async function runGoNoGo(jobId: string): Promise<GoNoGoType> {
  // ── Step 1: Pull requirements from Pinecone ───────────────────────────────
  console.log(`[gonogo] step 1/8 — fetching requirements for job ${jobId}`);
  const requirements = await fetchRequirementsByJob(jobId);
  if (requirements.length === 0) {
    throw new Error(
      `[gonogo] no requirements found in Pinecone for jobId "${jobId}". ` +
        'Run upsertRequirements before calling runGoNoGo.',
    );
  }
  console.log(`[gonogo] step 1/8 complete — ${requirements.length} requirements retrieved`);

  // ── Step 2: Get company profile ───────────────────────────────────────────
  console.log('[gonogo] step 2/8 — loading company profile');
  const profile = await getProfile();
  console.log(`[gonogo] step 2/8 complete — profile loaded for ${profile.company_name}`);

  // ── Step 3: Semantic search per requirement ────────────────────────────────
  // RULE: never cross-query namespaces in a single call
  // Uses semanticSearchBatch to embed all texts in one batch, then queries each
  // vector against Pinecone sequentially — avoids 283×2 = 566 inference calls.
  console.log('[gonogo] step 3/8 — semantic search (capabilities + past-bids)');

  const requirementTexts = requirements.map((r) => r.requirement_text);

  // Batch embed once per namespace query — NEVER cross-query namespaces
  const capabilityMatchSets = await semanticSearchBatch(
    requirementTexts,
    'capabilities',
    SEMANTIC_TOP_K,
  );

  const pastBidMatchSets = await semanticSearchBatch(
    requirementTexts,
    'past-bids',
    SEMANTIC_TOP_K,
  );

  // Flatten and deduplicate matches for the prompt
  const capabilityMatches = capabilityMatchSets.flat().filter((m) => m.score && m.score > 0.7);
  const pastBidMatches = pastBidMatchSets.flat().filter((m) => m.score && m.score > 0.6);

  // Build per-requirement match context (best capability score) and flag low-match ones.
  const matchContextMap = new Map<string, MatchContext>();
  const lowMatchRequirements: RequirementType[] = [];

  for (let i = 0; i < requirements.length; i++) {
    const req = requirements[i];
    if (!req) continue;
    const bestScore = capabilityMatchSets[i]?.[0]?.score ?? 0;
    matchContextMap.set(req.requirement_id, { bestScore });
    if (bestScore < LOW_MATCH_THRESHOLD) {
      lowMatchRequirements.push(req);
    }
  }

  console.log(
    `[gonogo] step 3/8 complete — ${capabilityMatches.length} capability matches, ` +
      `${pastBidMatches.length} past-bid matches | ` +
      `${lowMatchRequirements.length}/${requirements.length} requirements below ${LOW_MATCH_THRESHOLD} threshold`,
  );

  // ── Step 4: Gap analysis on low-match requirements only ───────────────────
  // Running on all requirements produces all-null results because individual
  // requirements look plausible in isolation. Low-match score (< 0.4) is the
  // reliable signal that the company's profile doesn't cover this area.
  console.log(
    `[gonogo] gap filter: ${lowMatchRequirements.length}/${requirements.length} requirements below ${LOW_MATCH_THRESHOLD} threshold — sending to gap analysis`,
  );
  console.log(
    `[gonogo] step 4/8 — gap analysis on ${lowMatchRequirements.length} low-match requirements`,
  );
  const gaps = await analyzeAllGaps(lowMatchRequirements, profile, matchContextMap);
  console.log(`[gonogo] step 4/8 complete — ${gaps.length} gaps identified`);

  // ── Step 5: Call Claude Sonnet ─────────────────────────────────────────────
  console.log('[gonogo] step 5/8 — calling Claude Sonnet for scoring');

  const userMessage = GONOGO_USER_TEMPLATE({
    jobId,
    requirementsJson: JSON.stringify(requirements, null, 2),
    profileJson: JSON.stringify(profile, null, 2),
    capabilityMatchesJson: JSON.stringify(
      capabilityMatches.map((m) => ({ id: m.id, score: m.score, metadata: m.metadata })),
      null,
      2,
    ),
    pastBidMatchesJson: JSON.stringify(
      pastBidMatches.map((m) => ({ id: m.id, score: m.score, metadata: m.metadata })),
      null,
      2,
    ),
    gapsJson: JSON.stringify(
      gaps.map((g) => ({ requirement_id: g.requirement_id, severity: g.severity })),
      null,
      2,
    ),
  });

  const response = await getClient().messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: GONOGO_PROMPT_V1,
    messages: [{ role: 'user', content: userMessage }],
  });

  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== 'text') {
    throw new Error('[gonogo] Claude returned an empty response');
  }

  // ── Step 6: Validate against GoNoGoSchema ─────────────────────────────────
  console.log('[gonogo] step 6/8 — validating output against GoNoGoSchema');

  let rawText = firstBlock.text.trim();

  // Strip accidental markdown fences if Claude ignores instructions
  if (rawText.startsWith('```')) {
    rawText = rawText.replace(/^```[^\n]*\n/, '').replace(/\n```$/, '').trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[gonogo] JSON.parse failed: ${msg}\n` +
        `  response length: ${rawText.length} chars\n` +
        `  first 200: ${rawText.slice(0, 200)}\n` +
        `  last  200: ${rawText.slice(-200)}`,
    );
    throw new Error(`[gonogo] Claude returned malformed JSON: ${msg}`);
  }
  const validated = GoNoGoSchema.parse(parsed);

  // ── Step 7: Apply score thresholds ────────────────────────────────────────
  console.log('[gonogo] step 7/8 — applying score thresholds');
  const recommendation = applyThreshold(validated.overall_score);

  // ── Step 8: Return validated result ───────────────────────────────────────
  const result: GoNoGoType = {
    ...validated,
    // Override recommendation with threshold logic (never trust Claude's label alone)
    recommendation,
    // Override gaps and compliance_summary with authoritative computed values
    gaps,
    compliance_summary: buildComplianceSummary(requirements),
  };

  // Final schema validation on the merged result
  const final = GoNoGoSchema.parse(result);

  console.log(
    `[gonogo] step 8/8 complete — score: ${final.overall_score}, ` +
      `recommendation: ${final.recommendation}, gaps: ${final.gaps.length}`,
  );
  // Explicit diagnostic log immediately before return so the gaps array
  // is always visible in the terminal regardless of log buffering.
  console.log(`[gonogo] gaps.length before return: ${final.gaps.length}`);
  if (final.gaps.length > 0) {
    console.log('[gonogo] gaps:', JSON.stringify(final.gaps, null, 2));
  } else {
    console.log('[gonogo] gaps: [] — check [gap-analysis] logs above for raw/null/parse breakdown');
  }

  return final;
}

export const goNoGoService = { runGoNoGo } as const;
