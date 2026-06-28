import { readFile } from 'fs/promises';
import { basename } from 'path';

export interface PageMarkdown {
  pageNumber: number;
  markdown: string;
}

// ─── LlamaParse REST API types ───────────────────────────────────────────────

interface LlamaUploadResponse {
  id: string;
  status: string;
}

interface LlamaJobStatus {
  id: string;
  status: 'PENDING' | 'PROCESSING' | 'SUCCESS' | 'PARTIAL_SUCCESS' | 'ERROR' | 'CANCELED';
}

interface LlamaPage {
  page: number;
  text?: string;
  md?: string;
}

interface LlamaJsonResult {
  pages: LlamaPage[];
}

interface LlamaMarkdownResult {
  markdown: string;
}

// ─── Config ──────────────────────────────────────────────────────────────────

const BASE_URL = 'https://api.cloud.llamaindex.ai/api/parsing';
const POLL_INTERVAL_MS = 3_000;
const MAX_POLL_ATTEMPTS = 120; // 6 minutes maximum

// ─── REST helpers ─────────────────────────────────────────────────────────────

function requireApiKey(): string {
  const key = process.env['LLAMA_PARSE_API_KEY'];
  if (!key) throw new Error('LLAMA_PARSE_API_KEY is not set');
  return key;
}

async function uploadPdf(pdfPath: string, apiKey: string): Promise<string> {
  const fileBuffer = await readFile(pdfPath);
  const formData = new FormData();

  formData.append(
    'file',
    new Blob([fileBuffer], { type: 'application/pdf' }),
    basename(pdfPath),
  );
  // premium_mode enables Vision-Advanced Markdown parsing (multimodal).
  formData.append('premium_mode', 'true');

  const response = await fetch(`${BASE_URL}/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`LlamaParse upload failed [${response.status}]: ${text}`);
  }

  const data = (await response.json()) as LlamaUploadResponse;

  if (!data.id) {
    throw new Error('LlamaParse upload response missing job id');
  }

  return data.id;
}

async function pollUntilComplete(
  llamaJobId: string,
  apiKey: string,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, POLL_INTERVAL_MS),
    );

    const response = await fetch(`${BASE_URL}/job/${llamaJobId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!response.ok) {
      throw new Error(`LlamaParse status poll failed [${response.status}]`);
    }

    const data = (await response.json()) as LlamaJobStatus;

    if (data.status === 'SUCCESS' || data.status === 'PARTIAL_SUCCESS') {
      return;
    }
    if (data.status === 'ERROR' || data.status === 'CANCELED') {
      throw new Error(`LlamaParse job terminated with status: ${data.status}`);
    }
    // PENDING or PROCESSING — continue polling
  }

  throw new Error(
    `LlamaParse job timed out after ${MAX_POLL_ATTEMPTS} attempts`,
  );
}

async function fetchJsonResult(
  llamaJobId: string,
  apiKey: string,
): Promise<PageMarkdown[]> {
  const response = await fetch(
    `${BASE_URL}/job/${llamaJobId}/result/json`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );

  if (!response.ok) {
    // Non-fatal: fall through to markdown fallback
    return [];
  }

  const data = (await response.json()) as LlamaJsonResult;

  if (!data.pages || data.pages.length === 0) {
    return [];
  }

  return data.pages
    .map((p): PageMarkdown => ({
      pageNumber: p.page,
      // LlamaParse returns either `md` or `text` depending on result_type
      markdown: (p.md ?? p.text ?? '').trim(),
    }))
    .filter((p) => p.markdown.length > 0);
}

// ─── Fallback: split raw markdown by form-feed or token estimate ──────────────

async function fetchMarkdownFallback(
  llamaJobId: string,
  apiKey: string,
): Promise<PageMarkdown[]> {
  const response = await fetch(
    `${BASE_URL}/job/${llamaJobId}/result/markdown`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `LlamaParse markdown fallback failed [${response.status}]: ${text}`,
    );
  }

  const data = (await response.json()) as LlamaMarkdownResult;
  const raw = data.markdown ?? '';

  // Prefer form-feed splits (explicit page breaks).
  if (raw.includes('\f')) {
    return raw
      .split('\f')
      .map((text, idx): PageMarkdown => ({
        pageNumber: idx + 1,
        markdown: text.trim(),
      }))
      .filter((p) => p.markdown.length > 0);
  }

  // Last resort: split on estimated token count (~4 chars per token).
  return splitByCharEstimate(raw);
}

/**
 * Split a long markdown string into per-page chunks at newline boundaries,
 * targeting ~3 000 tokens (≈12 000 characters) per chunk.
 */
function splitByCharEstimate(text: string): PageMarkdown[] {
  const CHARS_PER_PAGE = 12_000;
  const lines = text.split('\n');
  const pages: PageMarkdown[] = [];
  let current: string[] = [];
  let currentLen = 0;
  let pageNum = 1;

  for (const line of lines) {
    const lineLen = line.length + 1; // +1 for newline
    if (currentLen + lineLen > CHARS_PER_PAGE && current.length > 0) {
      pages.push({ pageNumber: pageNum++, markdown: current.join('\n') });
      current = [];
      currentLen = 0;
    }
    current.push(line);
    currentLen += lineLen;
  }

  if (current.length > 0) {
    pages.push({ pageNumber: pageNum, markdown: current.join('\n') });
  }

  return pages.filter((p) => p.markdown.length > 0);
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Upload a PDF to LlamaParse, poll for completion, and return an array of
 * per-page markdown strings (one object per page).
 *
 * Pages are never merged — each PageMarkdown object maps to exactly one
 * source page so that shredder-service can attach the correct image_url.
 */
export async function extractMarkdown(
  pdfPath: string,
  // jobId is reserved for future caching / deduplication of LlamaParse calls
  _jobId: string,
): Promise<PageMarkdown[]> {
  const apiKey = requireApiKey();

  const llamaJobId = await uploadPdf(pdfPath, apiKey);
  await pollUntilComplete(llamaJobId, apiKey);

  // Prefer structured JSON result (has per-page boundaries).
  const jsonPages = await fetchJsonResult(llamaJobId, apiKey);
  if (jsonPages.length > 0) {
    return jsonPages;
  }

  // Fallback: raw markdown → form-feed or token-estimate split.
  return fetchMarkdownFallback(llamaJobId, apiKey);
}
