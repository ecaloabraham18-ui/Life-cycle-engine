import Anthropic from '@anthropic-ai/sdk';
import { GapSchema, type GapType } from '../schemas/gonogo.schema.js';
import type { RequirementType } from '../schemas/requirement.schema.js';
import type { ProfileType } from '../schemas/profile.schema.js';
import {
  GAP_ANALYSIS_PROMPT_V1,
  GAP_ANALYSIS_USER_TEMPLATE,
} from '../prompts/gap-analysis.prompt.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const MODEL = 'claude-haiku-4-5';
const MAX_TOKENS = 1024;

// Haiku tier: 50 req/min. Run in batches of 8 with a 10-second pause between
// batches → ~48 req/min, safely under the limit.
const BATCH_SIZE = 8;
const BATCH_DELAY_MS = 10_000;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Similarity context from step 3 semantic search, passed per requirement. */
export interface MatchContext {
  bestScore: number;
}

// ─── Client (lazy singleton) ──────────────────────────────────────────────────

let _client: Anthropic | null = null;

function getClient(): Anthropic {
  if (_client) return _client;
  _client = new Anthropic();
  return _client;
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Core analysis ────────────────────────────────────────────────────────────

/**
 * Analyzes a single low-match requirement against company capabilities.
 * matchContext carries the similarity score from step 3 so the prompt
 * can tell Claude how weakly the requirement matched the company profile.
 * Returns null if no gap exists; returns GapType if a gap is found.
 */
export async function analyzeGap(
  requirement: RequirementType,
  profile: ProfileType,
  matchContext?: MatchContext,
): Promise<GapType | null> {
  const pastBidsSummary = profile.past_bids
    .map((b) => `${b.bid_id} | ${b.rfp_title} | ${b.outcome} | NAICS ${b.naics} | ${b.summary}`)
    .join('\n');

  const userMessage = GAP_ANALYSIS_USER_TEMPLATE({
    requirementJson: JSON.stringify(requirement, null, 2),
    certifications: profile.certifications,
    naicsCodes: profile.naics_codes,
    capeSummary: profile.cape_summary,
    pastBidsSummary: pastBidsSummary || undefined,
    bestMatchScore: matchContext?.bestScore,
  });

  const response = await getClient().messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: GAP_ANALYSIS_PROMPT_V1,
    messages: [{ role: 'user', content: userMessage }],
  });

  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== 'text') {
    console.warn(`[gap-analysis] empty response for ${requirement.requirement_id}`);
    return null;
  }

  const raw = firstBlock.text.trim();

  console.log(
    `[gap-analysis] ${requirement.requirement_id} (score:${matchContext?.bestScore.toFixed(3) ?? 'n/a'}) raw: ${raw.slice(0, 200)}`,
  );

  if (raw === 'null' || raw === '') return null;

  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  if (cleaned === 'null' || cleaned === '') return null;

  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (parsed === null) return null;
    const gap = GapSchema.parse(parsed);
    console.log(`[gap-analysis] ${requirement.requirement_id} → GAP (${gap.severity})`);
    return gap;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[gap-analysis] ${requirement.requirement_id} parse error: ${msg} | cleaned: ${cleaned.slice(0, 300)}`,
    );
    return null;
  }
}

/**
 * Runs gap analysis on a pre-filtered set of low-match requirements.
 * matchContextMap carries per-requirement similarity scores from step 3.
 * Batched to stay under the 50 req/min Haiku rate limit.
 */
export async function analyzeAllGaps(
  requirements: RequirementType[],
  profile: ProfileType,
  matchContextMap?: Map<string, MatchContext>,
): Promise<GapType[]> {
  console.log(
    `[gap-analysis] analyzing ${requirements.length} low-match requirements ` +
      `in batches of ${BATCH_SIZE} (${BATCH_DELAY_MS}ms between batches)`,
  );

  const gaps: GapType[] = [];
  let failCount = 0;
  let batchNum = 0;

  for (let i = 0; i < requirements.length; i += BATCH_SIZE) {
    const batch = requirements.slice(i, i + BATCH_SIZE);
    batchNum++;
    console.log(
      `[gap-analysis] batch ${batchNum} — requirements ${i + 1}–${i + batch.length}`,
    );

    const settled = await Promise.allSettled(
      batch.map((req) =>
        analyzeGap(req, profile, matchContextMap?.get(req.requirement_id)),
      ),
    );

    const nonNullCount = settled.filter(
      (r) => r.status === 'fulfilled' && (r as PromiseFulfilledResult<GapType | null>).value !== null,
    ).length;
    console.log(
      `[gap-analysis] batch ${batchNum} allSettled: total:${settled.length} fulfilled:${settled.filter((r) => r.status === 'fulfilled').length} non-null:${nonNullCount}`,
    );

    let batchGaps = 0;
    let batchNulls = 0;
    let batchFails = 0;

    for (const result of settled) {
      if (result.status === 'rejected') {
        failCount++;
        batchFails++;
        console.warn(`[gap-analysis] rejected: ${String(result.reason)}`);
        continue;
      }
      if (result.value !== null) {
        gaps.push(result.value);
        batchGaps++;
      } else {
        batchNulls++;
      }
    }

    console.log(
      `[gap-analysis] batch ${batchNum} done — gaps:${batchGaps} nulls:${batchNulls} fails:${batchFails} | running total: ${gaps.length}`,
    );

    if (i + BATCH_SIZE < requirements.length) {
      await sleep(BATCH_DELAY_MS);
    }
  }

  if (failCount > 0) {
    console.warn(`[gap-analysis] ${failCount}/${requirements.length} analyses failed`);
  }

  console.log(`[gap-analysis] complete — ${gaps.length} gaps identified`);
  return gaps;
}

export const gapAnalysisService = { analyzeGap, analyzeAllGaps } as const;
