import { readFile, writeFile } from 'fs/promises';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ProfileSchema, type ProfileType, type PastBidType } from '../schemas/profile.schema.js';
import {
  upsertCapabilities,
  upsertPastBids,
  deleteNamespace,
} from './embedding-service.js';

// ─── Path resolution ──────────────────────────────────────────────────────────

// Resolve relative to this file: packages/core/src/services/ → ../../../../data/
const __dirname = dirname(fileURLToPath(import.meta.url));
const PROFILE_PATH = resolve(__dirname, '../../../../data/company-profile.json');

// ─── File I/O ─────────────────────────────────────────────────────────────────

async function readProfile(): Promise<ProfileType> {
  const raw = await readFile(PROFILE_PATH, 'utf-8');
  return ProfileSchema.parse(JSON.parse(raw));
}

async function writeProfile(profile: ProfileType): Promise<void> {
  await writeFile(PROFILE_PATH, JSON.stringify(profile, null, 2), 'utf-8');
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function getProfile(): Promise<ProfileType> {
  return readProfile();
}

export async function updateProfile(data: Partial<ProfileType>): Promise<ProfileType> {
  const current = await readProfile();
  const updated = ProfileSchema.parse({ ...current, ...data });
  await writeProfile(updated);
  await reEmbedProfile();
  return updated;
}

export async function addPastBid(bid: PastBidType): Promise<ProfileType> {
  const current = await readProfile();
  // Prevent duplicate bid_ids
  const filtered = current.past_bids.filter((b) => b.bid_id !== bid.bid_id);
  const updated: ProfileType = { ...current, past_bids: [...filtered, bid] };
  await writeProfile(updated);
  await reEmbedProfile();
  return updated;
}

export async function removePastBid(bidId: string): Promise<ProfileType> {
  const current = await readProfile();
  const updated: ProfileType = {
    ...current,
    past_bids: current.past_bids.filter((b) => b.bid_id !== bidId),
  };
  await writeProfile(updated);
  await reEmbedProfile();
  return updated;
}

/**
 * Re-embeds ALL capabilities + past bids into Pinecone.
 * Clears both namespaces before upserting to prevent stale vectors.
 */
export async function reEmbedProfile(): Promise<void> {
  const profile = await readProfile();

  console.log(`[profile] re-embedding profile for ${profile.company_name}`);

  // Clear old vectors before re-upserting
  await deleteNamespace('capabilities');
  await deleteNamespace('past-bids');

  // Upsert fresh
  await upsertCapabilities(profile);
  await upsertPastBids(profile.past_bids);

  console.log(`[profile] re-embed complete`);
}

export const profileService = {
  getProfile,
  updateProfile,
  addPastBid,
  removePastBid,
  reEmbedProfile,
} as const;
