import { execFile } from 'child_process';
import { promisify } from 'util';
import { readdir, readFile, mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { storageService } from './storage-service.js';

const execFileAsync = promisify(execFile);

const IMAGEMAGICK = '/usr/local/bin/magick';

/**
 * Render every page of a PDF to PNG at 150 DPI, persist via
 * storage-service, and return a pageNumber → image_url map.
 *
 * Requires: ImageMagick `convert` on PATH.
 *   macOS:  brew install imagemagick   (prebuilt bottles available)
 *   Linux:  apt install imagemagick
 *
 * CONTRACT:
 * - Must be called BEFORE extraction starts. Always. No exceptions.
 * - A single page failure logs a warning and skips that page —
 *   it never crashes the pipeline.
 * - The returned map may have gaps if individual pages failed.
 */
export async function renderAllPages(
  pdfPath: string,
  jobId: string,
): Promise<Map<number, string>> {
  const imageUrlMap = new Map<number, string>();

  // Render to a temp directory first; storage-service owns the final path.
  const tmpDir = await mkdtemp(join(tmpdir(), `uptopflow-${jobId}-`));

  try {
    // ImageMagick output pattern: page-000.png, page-001.png, ... (0-indexed).
    // -density must come BEFORE the input file to set the read DPI for PDFs.
    const outputPattern = join(tmpDir, 'page-%03d.png');

    await execFileAsync(IMAGEMAGICK, ['-density', '150', pdfPath, outputPattern]);

    // Collect and sort the rendered PNGs (lexicographic = numeric order).
    const allFiles = await readdir(tmpDir);
    const pngFiles = allFiles
      .filter((f) => /^page-\d+\.png$/.test(f))
      .sort();

    const totalPages = pngFiles.length;

    if (totalPages === 0) {
      console.warn('[page-render] ImageMagick produced no output pages');
      return imageUrlMap;
    }

    for (const filename of pngFiles) {
      // Filename is page-NNN.png; NNN is 0-indexed.
      const match = /^page-(\d+)\.png$/.exec(filename);
      if (!match || match[1] === undefined) continue;

      const pageIndex = parseInt(match[1], 10);
      const pageNum = pageIndex + 1; // Convert to 1-indexed.

      try {
        const buffer = await readFile(join(tmpDir, filename));
        const imageUrl = await storageService.saveImage(jobId, pageNum, buffer);
        imageUrlMap.set(pageNum, imageUrl);
        console.log(`[page-render] page ${pageNum}/${totalPages} rendered`);
      } catch (err) {
        // Single-page failures must not crash the pipeline.
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[page-render] page ${pageNum}/${totalPages} failed: ${msg}`,
        );
      }
    }
  } finally {
    // Clean up temp files regardless of success or failure.
    await rm(tmpDir, { recursive: true, force: true });
  }

  return imageUrlMap;
}
