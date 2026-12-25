import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { facebookPostIdentity } from '../parser/facebook-og-media-refresh';
import { facebookGroupMatches, trustedCdnUrl } from '../parser/facebook-story-media';
import { convertGalleryPhoto, downloadPhoto } from '../parser/facebook-gallery-media';
import { knownFacebookMediaUrls, stableMediaHash } from '../parser/media-identity';
import { HostedMediaRepository } from './hosted-media.repo';
import { storeEncodedPhotoSync } from './hosted-media-store';

interface Candidate { sourceUrl: string; anchorId: string }
interface Post { id: string; groupId: string; groupUrl?: string; postUrl: string; classification: string; photos?: string[]; hostedMediaCandidates?: Candidate[]; observedPayload?: string }

function groupFromUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !['www.facebook.com','facebook.com','web.facebook.com'].includes(url.hostname)) return null;
    return url.pathname.match(/^\/groups\/([^/]+)\/?$/)?.[1] ?? null;
  } catch { return null; }
}

/** Provider attachments are an available subset, not proof of a complete album. */
export function extractBrightDataPhotos(attachments: unknown): Candidate[] {
  if (!Array.isArray(attachments)) return [];
  const seen = new Set<string>();
  const photos: Candidate[] = [];
  for (const item of attachments) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (String(a.type ?? '').toLowerCase() !== 'photo') continue;
    const anchorId = String(a.id ?? '');
    const sourceUrl = trustedCdnUrl(String(a.downloadable_url ?? a.url ?? ''));
    if (!/^\d+$/.test(anchorId) || !sourceUrl || seen.has(anchorId)) continue;
    seen.add(anchorId);
    photos.push({ sourceUrl, anchorId });
    if (photos.length === 50) break;
  }
  return photos;
}

export async function captureBrightDataMedia(
  db: DatabaseSync, root: string, posts: Post[],
  download: (url: string) => Promise<Buffer> = url => downloadPhoto(url, fetch),
): Promise<{ published: number; failed: number }> {
  const result = { published: 0, failed: 0 };
  const repo = new HostedMediaRepository(db);
  for (const post of posts) {
    if (post.classification !== 'HOUSING_SUPPLY' || !Array.isArray(post.hostedMediaCandidates)) continue;
    const identity = facebookPostIdentity(post.postUrl ?? '');
    const urlGroup = groupFromUrl(post.groupUrl ?? '');
    if (!identity || identity.postId !== String(post.id) ||
      !(facebookGroupMatches(identity.groupId, String(post.groupId)) || urlGroup && facebookGroupMatches(identity.groupId, urlGroup))) continue;
    const sources = db.prepare("SELECT s.id,s.canonical_url,s.classification,s.media_hash,s.raw_payload_json,r.url AS registry_url FROM source_items s JOIN source_registry r ON r.id=s.source_registry_id WHERE s.source_type='FACEBOOK_GROUP' AND s.external_id=? AND s.group_id=? LIMIT 2")
      .all(String(post.id), String(post.groupId)) as Array<{id:number; canonical_url:string; classification:string; media_hash:string|null; raw_payload_json:string; registry_url:string|null}>;
    if (sources.length !== 1 || sources[0].classification !== 'HOUSING_SUPPLY') continue;
    const source = sources[0];
    if (post.observedPayload !== undefined && post.observedPayload !== source.raw_payload_json) continue;
    if ((stableMediaHash(post.photos ?? []) ?? null) !== source.media_hash) continue;
    const storedIdentity = facebookPostIdentity(source.canonical_url ?? '');
    if (!storedIdentity || storedIdentity.postId !== identity.postId || !facebookGroupMatches(storedIdentity.groupId, identity.groupId)) continue;
    if (!facebookGroupMatches(identity.groupId, String(post.groupId)) &&
        !facebookGroupMatches(identity.groupId, groupFromUrl(source.registry_url ?? '') ?? '')) continue;
    if (repo.getActiveGallery(source.id).length) continue;
    const candidates = extractBrightDataPhotos(post.hostedMediaCandidates.map(p => ({ type:'Photo', id:p.anchorId, downloadable_url:p.sourceUrl })));
    if (!candidates.length || candidates.some(candidate => !post.photos?.includes(candidate.sourceUrl))) continue;
    const converted: Array<{candidate:Candidate; full:Buffer; thumb:Buffer}> = [];
    const deadline = Date.now() + 60_000;
    for (const [index, candidate] of candidates.entries()) {
      if (Date.now() >= deadline) { result.failed += candidates.length - index; break; }
      try { converted.push({ candidate, ...await convertGalleryPhoto(await download(candidate.sourceUrl)) }); }
      catch { result.failed++; }
    }
    if (!converted.length) continue;
    mkdirSync(root, { recursive:true, mode:0o700 });
    db.exec('BEGIN IMMEDIATE');
    try {
      // Never replace a gallery that another process has published while downloading.
      const current = db.prepare('SELECT s.media_hash,s.classification,s.raw_payload_json,s.canonical_url,s.group_id,s.external_id,r.url AS registry_url FROM source_items s JOIN source_registry r ON r.id=s.source_registry_id WHERE s.id=?').get(source.id) as {media_hash:string|null; classification:string;raw_payload_json:string;canonical_url:string;group_id:string;external_id:string;registry_url:string|null} | undefined;
      if (current && current.media_hash === source.media_hash && current.raw_payload_json === source.raw_payload_json && current.canonical_url === source.canonical_url && current.registry_url === source.registry_url && current.group_id === String(post.groupId) && current.external_id === String(post.id) && current.classification === 'HOUSING_SUPPLY' && !repo.getActiveGallery(source.id).length) {
        const photos = converted.map(({candidate,full,thumb}) => ({ ...candidate,
          full:storeEncodedPhotoSync(root,full), thumb:storeEncodedPhotoSync(root,thumb) }));
        repo.publishGallery(source.id, new Date().toISOString(), photos);
        result.published++;
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return result;
}

/** Reconstruct pending work from the persisted source payload after interruption. */
export async function runBrightDataMediaCycle(
  db: DatabaseSync, state: DatabaseSync, root: string, now = Date.now(),
  download?: (url: string) => Promise<Buffer>,
): Promise<void> {
  state.exec(`CREATE TABLE IF NOT EXISTS media_attempts (
    source_id INTEGER PRIMARY KEY, media_hash TEXT, attempts INTEGER NOT NULL,
    next_ms INTEGER NOT NULL, status TEXT NOT NULL
  )`);
  const sources = db.prepare(`SELECT s.id,s.media_hash,s.raw_payload_json,s.external_id,s.group_id,s.canonical_url,r.url AS registry_url FROM source_items s JOIN source_registry r ON r.id=s.source_registry_id
    WHERE s.source_type='FACEBOOK_GROUP' AND s.classification='HOUSING_SUPPLY'
      AND s.last_seen_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')
      AND json_valid(s.raw_payload_json) AND json_type(s.raw_payload_json,'$.hostedMediaCandidates')='array'
      AND json_array_length(s.raw_payload_json,'$.hostedMediaCandidates')>0
      AND NOT EXISTS (SELECT 1 FROM hosted_media_galleries g WHERE g.source_item_id=s.id AND g.is_active=1 AND g.purged_at IS NULL)
    ORDER BY s.id`).all() as Array<{id:number;media_hash:string|null;raw_payload_json:string;external_id:string;group_id:string;canonical_url:string;registry_url:string|null}>;
  for (const source of sources) {
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(source.raw_payload_json) as Record<string, unknown>; } catch { continue; }
    const post: Post = { id:source.external_id, groupId:source.group_id, groupUrl:source.registry_url ?? undefined,
      postUrl:source.canonical_url, classification:'HOUSING_SUPPLY', photos:knownFacebookMediaUrls(raw),
      hostedMediaCandidates:raw.hostedMediaCandidates as Candidate[], observedPayload:source.raw_payload_json };
    const inputHash = createHash('sha256').update(JSON.stringify([source.media_hash,post.id,post.groupId,post.groupUrl,post.postUrl,post.photos,post.hostedMediaCandidates])).digest('hex');
    let attempt = state.prepare('SELECT media_hash,attempts,next_ms,status FROM media_attempts WHERE source_id=?').get(source.id) as
      {media_hash:string|null;attempts:number;next_ms:number;status:string} | undefined;
    if (!attempt || attempt.media_hash !== inputHash) {
      state.prepare("INSERT INTO media_attempts(source_id,media_hash,attempts,next_ms,status) VALUES (?,?,0,0,'pending') ON CONFLICT(source_id) DO UPDATE SET media_hash=excluded.media_hash,attempts=0,next_ms=0,status='pending'").run(source.id,inputHash);
      attempt = {media_hash:inputHash,attempts:0,next_ms:0,status:'pending'};
    }
    if (attempt.status !== 'pending' || attempt.next_ms > now) continue;
    let outcome: { published:number; failed:number } | undefined;
    try {
      outcome = await captureBrightDataMedia(db,root,[post],download);
    } catch { /* Persist a bounded retry; ingestion remains independent. */ }
    const attempts = attempt.attempts + 1;
    const status = outcome?.published ? (outcome.failed ? 'partial' : 'done') : attempts >= 5 ? 'exhausted' : 'pending';
    const delay = Math.min(60 * 60_000, 60_000 * 2 ** (attempts - 1));
    state.prepare('UPDATE media_attempts SET attempts=?,next_ms=?,status=? WHERE source_id=?')
      .run(attempts,now+delay,status,source.id);
    return;
  }
}
