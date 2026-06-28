import { Pinecone } from '@pinecone-database/pinecone';
import type { ScoredPineconeRecord, RecordMetadata } from '@pinecone-database/pinecone';
import type { RequirementType } from '../schemas/requirement.schema.js';
import type { ProfileType, PastBidType } from '../schemas/profile.schema.js';

// ─── Pinecone Inference Embedding ────────────────────────────────────────────
// Uses Pinecone's hosted llama-text-embed-v2 model (1024 dims, cosine).
// Requires PINECONE_INDEX_NAME index created with dimension=1024, metric=cosine.

const EMBED_MODEL = 'llama-text-embed-v2';
const EMBED_BATCH_SIZE = 96; // Pinecone inference limit per call
const UPSERT_BATCH_SIZE = 100;

// ─── Pinecone client (lazy singleton) ────────────────────────────────────────

let _pinecone: Pinecone | null = null;

function getPinecone(): Pinecone {
  if (_pinecone) return _pinecone;
  const apiKey = process.env['PINECONE_API_KEY'];
  if (!apiKey) throw new Error('PINECONE_API_KEY is not set');
  _pinecone = new Pinecone({ apiKey });
  return _pinecone;
}

function getIndex() {
  const indexName = process.env['PINECONE_INDEX_NAME'];
  if (!indexName) throw new Error('PINECONE_INDEX_NAME is not set');
  return getPinecone().index(indexName);
}

// ─── Core embedding ───────────────────────────────────────────────────────────

/**
 * Embeds a batch of texts in a single Pinecone inference call.
 * Splits into EMBED_BATCH_SIZE chunks internally to respect API limits.
 */
async function embedBatch(texts: string[]): Promise<number[][]> {
  const pc = getPinecone();
  const allVectors: number[][] = [];

  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const chunk = texts.slice(i, i + EMBED_BATCH_SIZE);
    const result = await pc.inference.embed({
      model: EMBED_MODEL,
      inputs: chunk,
      parameters: { inputType: 'passage', truncate: 'END' },
    });

    for (const item of result.data) {
      if (item.vectorType !== 'dense' || !item.values) {
        throw new Error('Pinecone inference returned non-dense or empty embedding');
      }
      allVectors.push(item.values);
    }
  }

  return allVectors;
}

/**
 * Embeds a single text. Wrapper around embedBatch for one-off use.
 */
export async function embedText(text: string): Promise<number[]> {
  const results = await embedBatch([text]);
  const first = results[0];
  if (!first) throw new Error('embedBatch returned empty results');
  return first;
}

// ─── Upsert helper ────────────────────────────────────────────────────────────

async function upsertBatch(
  namespace: string,
  vectors: Array<{ id: string; values: number[]; metadata: RecordMetadata }>,
): Promise<void> {
  const index = getIndex();
  for (let i = 0; i < vectors.length; i += UPSERT_BATCH_SIZE) {
    await index.namespace(namespace).upsert({ records: vectors.slice(i, i + UPSERT_BATCH_SIZE) });
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Embeds all requirements in batches and upserts to namespace "rfp-requirements".
 * Vector ID format: `${jobId}:${requirement_id}` — enables list-by-prefix retrieval.
 * Metadata stores full RequirementType so it can be reconstructed without re-embedding.
 */
export async function upsertRequirements(
  jobId: string,
  requirements: RequirementType[],
): Promise<void> {
  if (requirements.length === 0) return;

  console.log(`[embedding] embedding ${requirements.length} requirements for job ${jobId}`);

  const texts = requirements.map((r) => r.requirement_text);
  const vectors = await embedBatch(texts);

  const records = requirements.map((req, i) => {
    const values = vectors[i];
    if (!values) throw new Error(`Missing embedding for requirement index ${i}`);
    return {
      id: `${jobId}:${req.requirement_id}`,
      values,
      metadata: {
        jobId,
        requirement_id: req.requirement_id,
        requirement_text: req.requirement_text,
        compliance_logic: req.compliance_logic,
        page_reference: req.page_reference,
        image_url: req.image_url ?? '',
      } satisfies RecordMetadata,
    };
  });

  await upsertBatch('rfp-requirements', records);
  console.log(`[embedding] ${requirements.length} requirements upserted → rfp-requirements`);
}

/**
 * Embeds company capabilities and upserts to namespace "capabilities".
 */
export async function upsertCapabilities(profile: ProfileType): Promise<void> {
  const text = [
    `Company: ${profile.company_name}`,
    `NAICS: ${profile.naics_codes.join(', ')}`,
    `Certifications: ${profile.certifications.join(', ')}`,
    `Capabilities: ${profile.cape_summary}`,
  ].join('\n');

  const [values] = await embedBatch([text]);
  if (!values) throw new Error('embedBatch returned empty for capabilities');

  await upsertBatch('capabilities', [
    {
      id: `capabilities:${profile.company_name}`,
      values,
      metadata: {
        company_name: profile.company_name,
        naics_codes: profile.naics_codes.join(', '),
        certifications: profile.certifications.join(', '),
        cape_summary: profile.cape_summary,
      } satisfies RecordMetadata,
    },
  ]);

  console.log(`[embedding] capabilities upserted for ${profile.company_name}`);
}

/**
 * Embeds each past bid summary in a single batch and upserts to namespace "past-bids".
 */
export async function upsertPastBids(bids: PastBidType[]): Promise<void> {
  if (bids.length === 0) return;

  console.log(`[embedding] embedding ${bids.length} past bids`);

  const texts = bids.map((bid) =>
    [
      `RFP: ${bid.rfp_title}`,
      `Outcome: ${bid.outcome}`,
      `NAICS: ${bid.naics}`,
      `Value: $${bid.contract_value.toLocaleString()}`,
      `Summary: ${bid.summary}`,
    ].join('\n'),
  );

  const vectors = await embedBatch(texts);

  const records = bids.map((bid, i) => {
    const values = vectors[i];
    if (!values) throw new Error(`Missing embedding for bid index ${i}`);
    return {
      id: bid.bid_id,
      values,
      metadata: {
        bid_id: bid.bid_id,
        rfp_title: bid.rfp_title,
        outcome: bid.outcome,
        contract_value: bid.contract_value,
        naics: bid.naics,
      } satisfies RecordMetadata,
    };
  });

  await upsertBatch('past-bids', records);
  console.log(`[embedding] ${bids.length} past bids upserted → past-bids`);
}

/**
 * Single reusable semantic search. Never cross-queries namespaces.
 */
export async function semanticSearch(
  query: string,
  namespace: string,
  topK: number,
): Promise<ScoredPineconeRecord[]> {
  const vector = await embedText(query);
  const index = getIndex();

  const result = await index.namespace(namespace).query({
    vector,
    topK,
    includeMetadata: true,
  });

  return result.matches ?? [];
}

/**
 * Batch semantic search: embeds all queries in one Pinecone inference batch,
 * then queries Pinecone sequentially for each vector.
 * Never cross-queries namespaces.
 */
export async function semanticSearchBatch(
  queries: string[],
  namespace: string,
  topK: number,
): Promise<ScoredPineconeRecord[][]> {
  if (queries.length === 0) return [];

  const vectors = await embedBatch(queries);
  const index = getIndex();

  const results: ScoredPineconeRecord[][] = [];
  for (const vector of vectors) {
    const result = await index.namespace(namespace).query({
      vector,
      topK,
      includeMetadata: true,
    });
    results.push(result.matches ?? []);
  }

  return results;
}

/**
 * Fetches all requirements for a jobId from Pinecone by listing vectors
 * with prefix `${jobId}:` then fetching metadata.
 */
export async function fetchRequirementsByJob(jobId: string): Promise<RequirementType[]> {
  const index = getIndex();
  const ns = index.namespace('rfp-requirements');

  const ids: string[] = [];
  let paginationToken: string | undefined;

  do {
    const page = await ns.listPaginated({
      prefix: `${jobId}:`,
      ...(paginationToken ? { paginationToken } : {}),
    });
    for (const vec of page.vectors ?? []) {
      if (vec.id) ids.push(vec.id);
    }
    paginationToken = page.pagination?.next;
  } while (paginationToken);

  if (ids.length === 0) return [];

  const requirements: RequirementType[] = [];

  for (let i = 0; i < ids.length; i += UPSERT_BATCH_SIZE) {
    const batch = ids.slice(i, i + UPSERT_BATCH_SIZE);
    const fetched = await ns.fetch({ ids: batch });

    for (const record of Object.values(fetched.records)) {
      const m = record.metadata;
      if (!m) continue;
      requirements.push({
        requirement_id: String(m['requirement_id'] ?? ''),
        requirement_text: String(m['requirement_text'] ?? ''),
        compliance_logic: String(m['compliance_logic'] ?? ''),
        page_reference: String(m['page_reference'] ?? ''),
        image_url: m['image_url'] ? String(m['image_url']) : null,
      });
    }
  }

  requirements.sort((a, b) => a.requirement_id.localeCompare(b.requirement_id));
  return requirements;
}

/**
 * Deletes all vectors in a namespace. Used by profile-service before re-embedding.
 */
export async function deleteNamespace(namespace: string): Promise<void> {
  const index = getIndex();
  try {
    await index.namespace(namespace).deleteAll();
    console.log(`[embedding] deleted all vectors in namespace ${namespace}`);
  } catch (err) {
    // 404 means namespace is already empty — nothing to delete
    const is404 = err instanceof Error && err.message.includes('404');
    if (!is404) throw err;
    console.log(`[embedding] namespace ${namespace} already empty — skipping delete`);
  }
}
