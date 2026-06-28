// PHASE 2 SWAP: To migrate to S3, replace saveImage with
// an AWS SDK PutObject call, getImagePath with a signed URL
// generator, and imageExists with a HeadObject check.
// No other files need to change.

import { existsSync } from 'fs';
import { mkdir, writeFile, readFile } from 'fs/promises';
import { join, resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Resolve relative to this file: packages/core/src/services/ → ../../../../data/page-images/
const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_IMAGE_DIR = resolve(__dirname, '../../../../data/page-images');

function zeroPad(pageNum: number): string {
  return String(pageNum).padStart(3, '0');
}

// All path logic lives exclusively in this module.
function resolveJobDir(jobId: string): string {
  return join(BASE_IMAGE_DIR, jobId);
}

function resolveImagePath(jobId: string, pageNum: number): string {
  return join(resolveJobDir(jobId), `page-${zeroPad(pageNum)}.png`);
}

function buildImageUrl(jobId: string, pageNum: number): string {
  // Relative URL served by the API — never an absolute filesystem path.
  return `data/page-images/${jobId}/page-${zeroPad(pageNum)}.png`;
}

/**
 * Persist a PNG buffer to disk and return its canonical image_url.
 * The returned URL is what gets stored on RequirementType.image_url.
 */
async function saveImage(
  jobId: string,
  pageNum: number,
  buffer: Buffer,
): Promise<string> {
  const dir = resolveJobDir(jobId);
  await mkdir(dir, { recursive: true });
  await writeFile(resolveImagePath(jobId, pageNum), buffer);
  return buildImageUrl(jobId, pageNum);
}

/**
 * Returns the absolute filesystem path for a stored page image.
 * Used internally by services that need to read the raw file
 * (e.g. shredder-service for base64 encoding in vision mode).
 * Do NOT call this from route handlers — use readImage() instead.
 */
function getImagePath(jobId: string, pageNum: number): string {
  return resolveImagePath(jobId, pageNum);
}

/**
 * Synchronous existence check (used in hot paths where async would
 * complicate control flow).
 */
function imageExists(jobId: string, pageNum: number): boolean {
  return existsSync(resolveImagePath(jobId, pageNum));
}

/**
 * Read a stored page image as a Buffer.
 * This is the preferred method for reading images in other services
 * — no raw filesystem paths leave this module.
 */
async function readImage(jobId: string, pageNum: number): Promise<Buffer> {
  return readFile(resolveImagePath(jobId, pageNum));
}

export const storageService = {
  saveImage,
  getImagePath,
  imageExists,
  readImage,
} as const;

export type StorageService = typeof storageService;
