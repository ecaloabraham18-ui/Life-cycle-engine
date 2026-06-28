import Anthropic from '@anthropic-ai/sdk';
import { storageService } from './storage-service.js';
import {
  EXTRACTION_PROMPT_V1,
  VERIFICATION_PROMPT_V1,
} from '../prompts/extraction.prompt.js';
import { RequirementSchema, type RequirementType } from '../schemas/requirement.schema.js';

// ─── Config ──────────────────────────────────────────────────────────────────

const MODEL = 'claude-sonnet-4-6';
const MAX_TOKENS = 4096;
// ~3 000 tokens × 4 chars/token = 12 000 chars per chunk
const CHUNK_CHARS = 12_000;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ShredderInput {
  markdown: string;
  pageNumber: number;
  jobId: string;
  imageUrl: string | null;
}

// Raw shape Claude returns before we attach image_url and validate.
interface RawRequirement {
  requirement_id: string;
  requirement_text: string;
  compliance_logic: string;
  page_reference: string;
}

// ─── Utilities ───────────────────────────────────────────────────────────────

function getClient(): Anthropic {
  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
  return new Anthropic({ apiKey });
}

/**
 * Strip markdown code fences that Claude sometimes adds even when instructed
 * not to. Handles ```json ... ``` and ``` ... ```.
 */
function cleanJsonResponse(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
}

/**
 * Split markdown into chunks of at most CHUNK_CHARS, breaking at newlines
 * so we never cut mid-sentence.
 */
function chunkMarkdown(text: string): string[] {
  if (text.length <= CHUNK_CHARS) return [text];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;

  for (const line of lines) {
    const lineLen = line.length + 1;
    if (currentLen + lineLen > CHUNK_CHARS && current.length > 0) {
      chunks.push(current.join('\n'));
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += lineLen;
  }

  if (current.length > 0) chunks.push(current.join('\n'));

  return chunks;
}

/**
 * Detect whether this page needs vision mode.
 * Trigger: markdown contains table syntax ("| ") or image syntax ("![").
 */
function detectMode(markdown: string): 'VISION_MODE' | 'TEXT_MODE' {
  if (markdown.includes('| ') || markdown.includes('![')) {
    return 'VISION_MODE';
  }
  return 'TEXT_MODE';
}

// ─── Step 2: Extraction call ─────────────────────────────────────────────────

async function extractChunk(
  client: Anthropic,
  chunk: string,
  pageNumber: number,
  mode: 'VISION_MODE' | 'TEXT_MODE',
  jobId: string,
): Promise<RawRequirement[]> {
  const pageRef = `Page ${pageNumber}`;
  const userText =
    mode === 'VISION_MODE'
      ? `Extract all requirements from the following RFP page content.\nBoth the markdown and the page image are provided — use both sources.\nPay close attention to tables and figures visible in the image.\n\n<source_markdown>\n${chunk}\n</source_markdown>\n\nCurrent page reference: ${pageRef}.`
      : `Extract all requirements from the following RFP page content.\n\n<source>\n${chunk}\n</source>\n\nCurrent page reference: ${pageRef}.`;

  const content: Anthropic.MessageParam['content'] =
    mode === 'VISION_MODE' && storageService.imageExists(jobId, pageNumber)
      ? await buildVisionContent(userText, jobId, pageNumber)
      : userText;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: EXTRACTION_PROMPT_V1,
    messages: [{ role: 'user', content }],
  });

  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== 'text') {
    throw new Error(`Unexpected response type from Claude: ${firstBlock?.type}`);
  }

  const cleaned = cleanJsonResponse(firstBlock.text);
  const parsed: unknown = JSON.parse(cleaned);

  if (!Array.isArray(parsed)) {
    throw new Error('Claude extraction response is not a JSON array');
  }

  return parsed as RawRequirement[];
}

async function buildVisionContent(
  userText: string,
  jobId: string,
  pageNumber: number,
): Promise<Anthropic.MessageParam['content']> {
  const imageBuffer = await storageService.readImage(jobId, pageNumber);
  const base64Data = imageBuffer.toString('base64');

  return [
    {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: base64Data,
      },
    },
    {
      type: 'text',
      text: userText,
    },
  ];
}

// ─── Step 3: Pass 3 verification ─────────────────────────────────────────────

async function verifyRequirements(
  client: Anthropic,
  requirements: RawRequirement[],
  markdown: string,
  mode: 'VISION_MODE' | 'TEXT_MODE',
  jobId: string,
  pageNumber: number,
): Promise<Set<string>> {
  if (requirements.length === 0) return new Set();

  const requirementsSummary = JSON.stringify(
    requirements.map((r) => ({
      requirement_id: r.requirement_id,
      requirement_text: r.requirement_text,
    })),
    null,
    2,
  );

  const userText = `Requirements to verify:\n${requirementsSummary}\n\nSource document:\n<source>\n${markdown}\n</source>`;

  const content: Anthropic.MessageParam['content'] =
    mode === 'VISION_MODE' && storageService.imageExists(jobId, pageNumber)
      ? await buildVisionContent(userText, jobId, pageNumber)
      : userText;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    system: VERIFICATION_PROMPT_V1,
    messages: [{ role: 'user', content }],
  });

  const firstBlock = response.content[0];
  if (!firstBlock || firstBlock.type !== 'text') return new Set();

  const cleaned = cleanJsonResponse(firstBlock.text);

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    // Verification response was malformed — treat as all-passing to be safe.
    console.warn(
      '[shredder] verification response was not valid JSON — skipping flag pass',
    );
    return new Set();
  }

  if (!Array.isArray(parsed)) return new Set();

  return new Set(parsed as string[]);
}

// ─── Step 4: Zod validation + image_url attachment ───────────────────────────

function validateAndAttach(
  raws: RawRequirement[],
  imageUrl: string | null,
  failedIds: Set<string>,
): RequirementType[] {
  const results: RequirementType[] = [];

  for (const raw of raws) {
    // Flag requirements that failed verification by prefixing with REVIEW-.
    const flaggedId =
      failedIds.has(raw.requirement_id) &&
      !raw.requirement_id.startsWith('REVIEW-')
        ? `REVIEW-${raw.requirement_id}`
        : raw.requirement_id;

    const candidate = {
      requirement_id: flaggedId,
      requirement_text: raw.requirement_text,
      compliance_logic: raw.compliance_logic,
      page_reference: raw.page_reference,
      image_url: imageUrl,
    };

    // Fail loudly on schema violations — no silent failures.
    const parsed = RequirementSchema.parse(candidate);
    results.push(parsed);
  }

  return results;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Process a single RFP page through the full extraction pipeline:
 *
 * 1. MODE DETECTION  — decide TEXT_MODE vs VISION_MODE
 * 2. EXTRACTION CALL — Claude extracts requirements per chunk
 * 3. VERIFICATION    — second Claude call confirms traceability
 * 4. ZOD VALIDATION  — schema-validates every requirement object
 *
 * Returns RequirementType[] with image_url already attached.
 * image_url is set HERE — never by extraction-service or page-render-service.
 */
export async function shredPage(input: ShredderInput): Promise<RequirementType[]> {
  const { markdown, pageNumber, jobId, imageUrl } = input;

  // Step 1 — Mode detection
  const mode = detectMode(markdown);
  console.log(`[shredder] page ${pageNumber} → ${mode}`);

  const client = getClient();

  // Step 2 — Extraction (chunk if > CHUNK_CHARS, merge results)
  const chunks = chunkMarkdown(markdown);
  const allRaw: RawRequirement[] = [];

  for (const chunk of chunks) {
    try {
      const chunkResults = await extractChunk(
        client,
        chunk,
        pageNumber,
        mode,
        jobId,
      );
      allRaw.push(...chunkResults);
    } catch (err) {
      // A chunk failure must not crash the page — warn and continue.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[shredder] page ${pageNumber} chunk extraction failed: ${msg}`);
    }
  }

  if (allRaw.length === 0) {
    return [];
  }

  // Step 3 — Pass 3 verification
  let failedIds: Set<string>;
  try {
    failedIds = await verifyRequirements(
      client,
      allRaw,
      markdown,
      mode,
      jobId,
      pageNumber,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[shredder] page ${pageNumber} verification failed: ${msg} — skipping flag pass`);
    failedIds = new Set();
  }

  // Step 4 — Zod validation + image_url attachment
  // image_url is set HERE and only HERE.
  return validateAndAttach(allRaw, imageUrl, failedIds);
}
