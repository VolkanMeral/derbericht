// Read side: loads ranked stories (clusters + their articles) for the pages.

import type { Category, Country } from "./sources.ts";
import type { ArticleRow, ClusterRow, Env, Story } from "./types.ts";
import { SCHEMA } from "./schema.ts";
import { MIGRATIONS } from "./license.ts";
import { tokens } from "./text.ts";

export interface StoryQuery {
  country?: Country;          // only stories with at least one source from this country
  boost?: Country;            // rank stories from this country higher (homepage)
  category?: Category;
  multiCountry?: boolean;     // DACH comparison: sources from 2+ countries
  minSources?: number;
  limit?: number;
  hours?: number;
}

// All clusters of the last 48 hours, read once per worker instance and minute and a half.
// Every page filters and ranks them in memory: one database read instead of ~10 range scans per page view.
const POOL_HOURS = 48;
const POOL_TTL = 90_000;
const pools = new WeakMap<object, { at: number; rows: Promise<ClusterRow[]> }>();

function clusterPool(env: Env): Promise<ClusterRow[]> {
  const now = Date.now();
  const hit = pools.get(env.DB);
  if (hit && now - hit.at < POOL_TTL) return hit.rows;
  const rows = env.DB.prepare("SELECT * FROM clusters WHERE last_update > ?").bind(now - POOL_HOURS * 3600 * 1000)
    .all<ClusterRow>().then((r) => r.results);
  pools.set(env.DB, { at: now, rows });
  rows.catch(() => pools.delete(env.DB));
  return rows;
}

/** After an ingest run in the same instance: next page view reads fresh clusters. */
export function invalidateStoryCache(env: Env): void {
  pools.delete(env.DB);
  statsCache.delete(env.DB);
}

export async function getStories(env: Env, q: StoryQuery): Promise<Story[]> {
  const now = Date.now();
  const since = now - Math.min(q.hours ?? 36, POOL_HOURS) * 3600 * 1000;
  const has = (c: ClusterRow, cc: string) => String(c.countries ?? "").includes(cc);
  // Score: every newsroom +3 (max 15), every hour since the story first appeared −0.75 and every hour
  // without new coverage −1. A long-running story with a trickle of new articles therefore gives way.
  const score = (c: ClusterRow) => Math.min(c.source_count, 15) * 3 - (now - c.first_seen) / 3600000 * 0.75
    - (now - c.last_update) / 3600000 + (q.boost && has(c, q.boost) ? 4 : 0);
  const clusters = (await clusterPool(env))
    .filter((c) => c.last_update > since
      && (!q.country || has(c, q.country))
      && (!q.category || c.category === q.category)
      && (!q.multiCountry || has(c, ","))
      && (!q.minSources || c.source_count >= q.minSources))
    .map((c) => [score(c), c] as const)
    .sort((x, y) => y[0] - x[0])
    .slice(0, q.limit ?? 30)
    .map(([, c]) => c);
  if (!clusters.length) return [];
  return attachArticles(env, clusters);
}

export async function getStory(env: Env, id: string): Promise<Story | null> {
  const c = await env.DB.prepare("SELECT * FROM clusters WHERE id = ?").bind(id).first<ClusterRow>();
  if (!c) return null;
  return (await attachArticles(env, [c]))[0] ?? null;
}

/** Search over the stored headlines and excerpts of the last days (index range, not the whole table). Every word must match. */
const SEARCH_DAYS = 4;
export async function searchStories(env: Env, query: string, limit = 40): Promise<Story[]> {
  const raw = query.toLowerCase().split(/\s+/).map((w) => w.replace(/[%_"'„“”«».,:;!?()]/g, "")).filter((w) => w.length >= 2).slice(0, 6);
  if (!raw.length) return [];
  const where: string[] = [];
  const args: unknown[] = [];
  for (const w of raw) {
    const t = tokens(w)[0]; // stemmed form, e.g. "wahlen" → matches "wahl", "wahlkampf"
    const parts = ["a.title LIKE ?", "a.teaser LIKE ?"];
    args.push(`%${w}%`, `%${w}%`);
    if (t) { parts.push("(' ' || a.tokens) LIKE ?"); args.push(`% ${t}%`); }
    where.push(`(${parts.join(" OR ")})`);
  }
  const now = Date.now();
  const { results: clusters } = await env.DB.prepare(
    `SELECT c.* FROM clusters c WHERE c.id IN (SELECT a.cluster_id FROM articles a WHERE a.published > ? AND ${where.join(" AND ")})
     ORDER BY (c.source_count * 2.0 - (? - c.last_update) / 3600000.0 / 6) DESC LIMIT ?`,
  ).bind(now - SEARCH_DAYS * 86400_000, ...args, now, limit).all<ClusterRow>();
  return clusters.length ? attachArticles(env, clusters) : [];
}

async function attachArticles(env: Env, clusters: ClusterRow[]): Promise<Story[]> {
  const ids = clusters.map((c) => c.id);
  const marks = ids.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.feed_id, a.url, a.title, a.teaser, a.category, a.country, a.published, a.paywall, a.cluster_id,
            f.publisher
     FROM articles a JOIN feeds f ON f.id = a.feed_id
     WHERE a.cluster_id IN (${marks}) ORDER BY a.published ASC`,
  ).bind(...ids).all<ArticleRow>();

  const by = new Map<string, ArticleRow[]>();
  for (const a of results) {
    const list = by.get(a.cluster_id!) ?? [];
    // One article per publisher in a story (feeds often repeat updates).
    if (!list.some((x) => x.publisher === a.publisher)) list.push(a);
    by.set(a.cluster_id!, list);
  }
  return clusters
    .map((c) => {
      const articles = by.get(c.id) ?? [];
      const lead = articles.find((a) => a.id === c.lead_id) ?? articles[0];
      return lead ? { ...c, articles, lead } : null;
    })
    .filter((s): s is Story => s !== null);
}

export async function getFeedList(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT publisher, country, homepage, active, terms_status, last_fetch, last_error FROM feeds ORDER BY country, publisher",
  ).all<{ publisher: string; country: Country; homepage: string; active: number; terms_status: string; last_fetch: number | null; last_error: string | null }>();
  return results;
}

const statsCache = new WeakMap<object, { at: number; v: Promise<{ articles: number; publishers: number }> }>();
export async function getStats(env: Env): Promise<{ articles: number; publishers: number }> {
  // Header figure "x articles from y newsrooms in 24 h": recomputed at most every 10 minutes per instance.
  const hit = statsCache.get(env.DB);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  const v = loadStats(env);
  statsCache.set(env.DB, { at: Date.now(), v });
  v.catch(() => statsCache.delete(env.DB));
  return v;
}

async function loadStats(env: Env): Promise<{ articles: number; publishers: number }> {
  const r = await env.DB.prepare(
    "SELECT COUNT(*) AS articles, COUNT(DISTINCT f.publisher) AS publishers FROM articles a JOIN feeds f ON f.id = a.feed_id WHERE a.published > ?",
  ).bind(Date.now() - 24 * 3600 * 1000).first<{ articles: number; publishers: number }>();
  return r ?? { articles: 0, publishers: 0 };
}

/** "Eilmeldung": a story that reached 4+ newsrooms within the last 3 hours. */
export async function getBreaking(env: Env, country?: Country): Promise<{ id: string; title: string; count: number } | null> {
  const now = Date.now();
  const [s] = await getStories(env, { country, minSources: 4, hours: 3, limit: 5 });
  if (!s || now - s.first_seen > 3 * 3600 * 1000) return null;
  return { id: s.id, title: s.lead.title, count: s.articles.length };
}

let schemaReady = false;

/** Short fingerprint of the schema: changes whenever a table, index or migration is added. */
function schemaVersion(): string {
  let h = 5381;
  for (const ch of [...SCHEMA, ...MIGRATIONS].join("\n")) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

/**
 * Creates missing tables once per worker instance, so no manual database setup is needed.
 * A new instance first reads one row with the stored schema version; only when it differs are the
 * ~30 CREATE … IF NOT EXISTS statements run (D1 insights: ~600 instance starts a day, each running
 * them all, was one of the largest read costs).
 */
export async function ensureSchema(env: Env): Promise<void> {
  if (schemaReady) return;
  const version = schemaVersion();
  try {
    const row = await env.DB.prepare("SELECT v FROM meta WHERE k = 'schema'").first<{ v: string }>();
    if (row?.v === version) { schemaReady = true; return; }
  } catch { /* meta table missing: first run with this code */ }
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  for (const m of MIGRATIONS) {
    try { await env.DB.prepare(m).run(); } catch { /* column exists already */ }
  }
  await env.DB.prepare("INSERT INTO meta (k, v) VALUES ('schema', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(version).run();
  schemaReady = true;
}

/** Latest single articles for the "Neueste Meldungen" column. */
export async function getLatest(env: Env, country?: Country, limit = 6): Promise<ArticleRow[]> {
  const where = country ? "AND a.country = ?" : "";
  const args: unknown[] = [Date.now() - 12 * 3600 * 1000, ...(country ? [country] : []), limit];
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.feed_id, a.url, a.title, a.teaser, a.category, a.country, a.published, a.paywall, a.cluster_id, f.publisher
     FROM articles a JOIN feeds f ON f.id = a.feed_id
     WHERE a.published > ? ${where} ORDER BY a.published DESC LIMIT ?`,
  ).bind(...args).all<ArticleRow>();
  return results;
}
