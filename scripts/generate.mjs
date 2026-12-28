#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, cpSync } from "node:fs";
import { buildTree } from "./build-tree.mjs";
import {
  renderDomainPage,
  renderLandingPage,
  renderRisingPage,
  renderTagsIndexPage,
  renderTagPage,
  renderProjectPage,
  renderComparePage,
  renderSearchPage,
  renderSubmitPage,
  renderMethodologyPage,
  renderContactPage,
  renderRisingArchivePage,
  renderRisingArchiveWeekPage,
  tagSlug,
  categorySlug,
  isTagPageIndexed,
} from "./render-page.mjs";
import { buildCompareRecord, buildCompareIndex } from "./compare-index.mjs";
import { explainSignal } from "./signal.mjs";
import { sortedHistory } from "../app/shared/star-history.js";
import { sortedEvents, pickReasonEvent } from "./project-events.mjs";
import { computeProjectSizing, computeVelocity, findInvalidSizes, RISING_WINDOWS_DAYS, MS_PER_DAY } from "./velocity.mjs";
import { computeLeaderboard, findAnomalies } from "./leaderboard.mjs";
import { computeSpiking, SPIKING_WINDOW_DAYS } from "./spiking.mjs";
import { TIERS, DEFAULT_TIER, composeTeaser } from "./tiers.mjs";
import { computeGroupGrowth, rankGroups } from "./group-growth.mjs";
import { buildTagGroups, computeTopTags, computeRisingTags } from "./tag-growth.mjs";
import { computeSimilarProjects } from "./similar-projects.mjs";
import { pickThisWeeksSignals } from "./this-weeks-signals.mjs";
import { buildSitemap, buildRobots } from "./seo.mjs";
import { pickBadgeClaim, renderBadgeSvg, computeCategoryRanks, bestArchivedRanks, buildShieldsEndpoint } from "./badge.mjs";
import { buildRisingFeed } from "./rss.mjs";
import { currentIsoWeek } from "./iso-week.mjs";
import { loadAllDomains, loadAllProjectEntities, loadLeaderboardSnapshots, loadLeaderboardSnapshot, joinDomainProjects } from "./data-store.mjs";

const DIST_DIR = "dist";
const APP_DIR = "app";
const LEADERBOARD_LIMIT = 20;
const TEASER_LIMIT = 5;
const TAG_WIDGET_LIMIT = 8;
const TAGS_INDEX_LIMIT = 30;
const TEASER_WINDOW_DAYS = RISING_WINDOWS_DAYS[0];

// The window the landing page's domain-momentum line and each domain page's
// category momentum report. Deliberately the same as the teaser window, so
// every headline number on a page describes the same period.
const MOMENTUM_WINDOW_DAYS = TEASER_WINDOW_DAYS;

// Empty string defaults to serving from the domain root, matching local
// `npm run dev`/`npm run generate` usage. Production deploys (GitHub Pages
// project sites are served under `/<repo>/`, not the domain root) set this
// via the BASE_PATH env var — see .github/workflows/deploy.yml.
const BASE_PATH = process.env.BASE_PATH ?? "";

// Absolute site origin, used to build absolute URLs (og:image, og:url) that
// link-preview scrapers require. When unset, falls back to a relative path
// — not spec-compliant, but better than failing the build outright.
const SITE_URL = process.env.SITE_URL ?? "";

// When set, writes a GitHub Pages CNAME file into the build output so the
// custom domain survives every deploy (Actions-based Pages publishing does
// not persist it any other way — see .github/workflows/deploy.yml).
const CNAME = process.env.CNAME ?? "";

const DEFAULT_OG_IMAGE = `${SITE_URL}${BASE_PATH}/og-default.png`;

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

// Pass 1: load every domain + project entity (data-store.mjs), validate,
// join, and size every domain's projects. Collects the full set of domains
// before any page is rendered — the Rising page's global leaderboard (Pass
// 2) spans every domain, so it can't be computed incrementally inside a
// single per-domain loop the way sizing can.
const rawDomains = await loadAllDomains();
const projectEntities = await loadAllProjectEntities();

if (rawDomains.length === 0) {
  throw new Error("Loaded 0 domains from the API — refusing to publish an empty site (check AWESOMEMAP_DATA_API_URL and the awesomemap-data deployment)");
}

const parsedDomains = [];
const seenSlugs = new Set();

for (const domain of rawDomains) {
  const domainPath = `data/domains/${domain.slug}.json`;
  const slug = domain.slug;

  if (typeof slug !== "string" || slug.length === 0 || !/^[a-z0-9-]+$/.test(slug)) {
    throw new Error(`${domainPath}: "slug" must be a non-empty string matching /^[a-z0-9-]+$/, got ${JSON.stringify(slug)}`);
  }
  if (seenSlugs.has(slug)) {
    throw new Error(`${domainPath}: duplicate slug "${slug}"`);
  }
  seenSlugs.add(slug);

  if (!Array.isArray(domain.projects)) {
    throw new Error(`${domainPath}: "projects" must be an array`);
  }
  for (const project of domain.projects) {
    if (!project.id || !Array.isArray(project.path)) {
      throw new Error(`${domainPath}: project missing "id" or non-array "path": ${JSON.stringify(project)}`);
    }
  }

  const joined = joinDomainProjects(domain, projectEntities); // throws on a dangling id reference (no data/projects/ entity file)

  const sizedProjects = joined.map((project) => {
    const { sizes, hasEnoughHistory, growth } = computeProjectSizing(project, project.history ?? []);
    return { ...project, sizes, hasEnoughHistory, growth };
  });

  const invalidSizeIds = findInvalidSizes(sizedProjects);
  if (invalidSizeIds.length > 0) {
    throw new Error(`${domainPath}: invalid computed size(s) for project id(s): ${invalidSizeIds.join(", ")}`);
  }

  // Project `image` values (when present) are already direct URLs into the
  // project's source repo — set by `enrich-domain.mjs` — so no local
  // resolution or copying is needed here.
  parsedDomains.push({ ...domain, projects: sizedProjects });
}

/**
 * Joins each candidate's most notable "why is this rising" event (if any)
 * onto a computeLeaderboard pool — the single most notable external mention
 * (HN/Lobsters/Reddit/Product Hunt/Bluesky/blog, see sources.md) within the
 * *same* `windowDays` trailing window the candidate's own growth stat was
 * computed over, so a months-old mention never gets attached to a recent
 * spike it has nothing to do with. Takes `windowDays` as a parameter, not a
 * module-level constant, because rising rows span three different windows
 * (7d/30d, `RISING_WINDOWS_DAYS`) and each row's reason must match its
 * own window — a project's 30-day row and its 7-day row can legitimately
 * point at different events, or only one of them may have one at all. Most
 * candidates get no `eventReason` in any given window — these events are
 * sparse by design — so this is a no-op for most of the pool.
 */
function withEventReason(pool, windowDays) {
  const cutoffDateStr = new Date(Date.now() - windowDays * MS_PER_DAY).toISOString().slice(0, 10);
  return pool.map((candidate) => {
    const reason = pickReasonEvent(projectEntities.get(candidate.id)?.events, cutoffDateStr);
    return reason ? { ...candidate, eventReason: reason } : candidate;
  });
}

// Pass 2: compute every tier's leaderboards (global + one per domain, per
// window), plus the 7-day-only Spiking list — this powers the /rising/ tabs,
// every teaser, and each project's tier rank below. Shape:
// leaderboardsByTier[tabKey][windowDays][scope].
function leaderboardsForEveryScope(compute) {
  const byScope = { global: compute("global") };
  for (const domain of parsedDomains) byScope[domain.slug] = compute(domain.slug);
  return byScope;
}

const leaderboardsByTier = {};
for (const tier of TIERS) {
  leaderboardsByTier[tier.key] = {};
  for (const windowDays of RISING_WINDOWS_DAYS) {
    leaderboardsByTier[tier.key][windowDays] = leaderboardsForEveryScope((scope) =>
      withEventReason(computeLeaderboard(parsedDomains, { scope, windowDays, limit: LEADERBOARD_LIMIT, tier: tier.key }), windowDays)
    );
  }
}
leaderboardsByTier.spiking = {
  [SPIKING_WINDOW_DAYS]: leaderboardsForEveryScope((scope) =>
    withEventReason(computeSpiking(parsedDomains, { scope, limit: LEADERBOARD_LIMIT }), SPIKING_WINDOW_DAYS)
  ),
};

// The anomaly guard drops these silently from every leaderboard above; say
// so in the build log so a real breakout wrongly caught can be spotted.
for (const windowDays of RISING_WINDOWS_DAYS) {
  for (const anomaly of findAnomalies(parsedDomains, { windowDays })) {
    console.warn(
      `Anomaly guard: excluded ${anomaly.id} from ${windowDays}d leaderboards (+${anomaly.starDelta} stars, +${anomaly.percentDelta.toFixed(0)}%)`
    );
  }
}

// Pass 2b: aggregate growth at the two grouping levels above a single project
// — the whole domain, and each category within a domain. This is the axis
// GitHub Trending doesn't have: a leaderboard answers "which project is
// rising", these answer "which ecosystem, and where inside it".
const domainGrowthByWindow = {};
for (const windowDays of RISING_WINDOWS_DAYS) {
  const bySlug = {};
  for (const domain of parsedDomains) {
    bySlug[domain.slug] = computeGroupGrowth(domain.projects, windowDays);
  }
  domainGrowthByWindow[windowDays] = bySlug;
}

// Categories are grouped by `path[0]`, the top-level category, which is
// uniform across domains — only artificial-intelligence nests deeper, and its
// `path[0]` is still its top-level category.
const categoryGrowthBySlug = {};
for (const domain of parsedDomains) {
  const byCategory = new Map();
  for (const project of domain.projects) {
    const category = project.path[0];
    if (category === undefined) continue;
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(project);
  }
  const groups = [...byCategory].map(([category, projects]) => ({
    key: category,
    growth: computeGroupGrowth(projects, MOMENTUM_WINDOW_DAYS),
  }));
  categoryGrowthBySlug[domain.slug] = rankGroups(groups);
}

// Precomputes each project's "unexpected breakout" number — how many times
// faster it grew (7d) than its own category did over the same window —
// reusing signal.mjs's explainSignal, the exact math a project's own detail
// page already surfaces (Pass 4, below). Doing it here (right after
// categoryGrowthBySlug, its only input besides each project's own growth)
// lets the this-week's-signals pools below join it on by id, instead of
// duplicating the category-relative math. A project curated into more than
// one domain is attributed to whichever domain's category classification
// this loop visits last — the same last-write-wins rule allProjectsWithDomain
// uses below, so a project's breakout number always matches the category its
// own /projects/ page names.
const breakoutInfoById = new Map();
for (const domain of parsedDomains) {
  for (const project of domain.projects) {
    const categoryEntry = categoryGrowthBySlug[domain.slug]?.find((category) => category.key === project.path[0]);
    const { relativeMultiple } = explainSignal({
      growthByWindow: project.growth,
      hasEnoughHistory: project.hasEnoughHistory,
      categoryGrowth7d: categoryEntry?.growth,
      categoryName: categoryEntry?.key,
    });
    if (relativeMultiple !== null) breakoutInfoById.set(project.id, { relativeMultiple, categoryName: categoryEntry.key });
  }
}

/** Joins each candidate's precomputed breakout number (if any) onto a computeLeaderboard pool, for pickThisWeeksSignals' `breakout` pick. */
function withBreakoutInfo(pool) {
  return pool.map((candidate) => ({ ...candidate, ...breakoutInfoById.get(candidate.id) }));
}

// Each project's star gain over the *previous* signals window (the 7 days
// ending a week ago) — the baseline pickThisWeeksSignals' `losingMomentum`
// compares this week's gain against. Reuses computeVelocity unchanged, just
// with history truncated to that earlier `now`, the same as-of trick
// leaderboard.mjs uses for its "yesterday" ranks. A project without enough
// history for that earlier window simply gets no entry.
const priorWeekCutoff = new Date(Date.now() - TEASER_WINDOW_DAYS * MS_PER_DAY);
const priorWeekCutoffStr = priorWeekCutoff.toISOString().slice(0, 10);
const prevStarDeltaById = new Map();
for (const domain of parsedDomains) {
  for (const project of domain.projects) {
    const truncated = (project.history ?? []).filter((entry) => entry.date <= priorWeekCutoffStr);
    const prior = computeVelocity(truncated, TEASER_WINDOW_DAYS, { now: priorWeekCutoff });
    if (prior.hasEnoughHistory) prevStarDeltaById.set(project.id, prior.starDelta);
  }
}

/** Joins each candidate's prior-week star gain (if known) onto a computeLeaderboard pool, for pickThisWeeksSignals' `losingMomentum` pick. */
function withPriorWeekDelta(pool) {
  return pool.map((candidate) =>
    prevStarDeltaById.has(candidate.id) ? { ...candidate, prevStarDelta: prevStarDeltaById.get(candidate.id) } : candidate
  );
}

// Pass 2c: group projects by shared tag (GitHub topics), then rank those
// groups by popularity and by growth — the same "how did this slice of the
// ecosystem move" question Pass 2b already answers for categories and
// domains, just grouped a third way. `tag-growth.mjs` owns every
// filtering/ranking rule; this pass only calls it and stores results for
// Pass 3's domain widget and the /tags/ pages built after the domain loop.
const domainTopTagsBySlug = {};
const domainRisingTagsBySlug = {};
for (const domain of parsedDomains) {
  const tagGroups = buildTagGroups(domain.projects);
  domainTopTagsBySlug[domain.slug] = computeTopTags(tagGroups, { limit: TAG_WIDGET_LIMIT });
  domainRisingTagsBySlug[domain.slug] = computeRisingTags(tagGroups, MOMENTUM_WINDOW_DAYS, { limit: TAG_WIDGET_LIMIT });
}

// Global tag groups additionally carry each project's originating domain
// (short name + slug) — a project's own record doesn't know that on its
// own, and a per-tag page needs it since tags cross domains.
// Dedupe by id: a project curated into more than one domain would otherwise
// be double-counted in every global tag group it lands in — fabricating
// tag pages that only clear MIN_PROJECTS_PER_TAG via the duplicate, and
// doubling totalStars/growth on every group containing one. Each project
// entity has exactly one `history` regardless of which domain(s) reference
// it (data-store.mjs's join), so unlike before the refactor there's no
// separate history map to merge here — last-write-wins only applies to the
// (identical) entity fields themselves on the rare id collision.
const allProjectsWithDomain = [
  ...new Map(
    parsedDomains.flatMap((domain) =>
      domain.projects.map((project) => [project.id, { ...project, domainSlug: domain.slug, domainShort: domain.shortName ?? domain.name }])
    )
  ).values(),
];
const globalTagGroups = buildTagGroups(allProjectsWithDomain);
const globalTopTags = computeTopTags(globalTagGroups, { limit: TAGS_INDEX_LIMIT });
const globalRisingTagsByWindow = {};
for (const windowDays of RISING_WINDOWS_DAYS) {
  globalRisingTagsByWindow[windowDays] = computeRisingTags(globalTagGroups, windowDays, { limit: TAGS_INDEX_LIMIT });
}

// Pass 3: render every domain's full page, embed page, category pages, and
// history.json, now that its teaser (the top of its own 7-day leaderboard)
// is available.
const domains = [];
const categoryPagePaths = [];

for (const domain of parsedDomains) {
  const { slug } = domain;

  // Each project's rank within its own size tier on its domain's
  // leaderboard, per window — the "#3 Breakout in AI" context the detail
  // panel shows. Stored per window (not
  // just the headline one) so it stays correct when the visitor switches
  // windows, matching the shape of the `growth` object already on each leaf.
  const rankedProjects = domain.projects.map((project) => {
    const domainRank = {};
    for (const windowDays of RISING_WINDOWS_DAYS) {
      let rankInfo = null;
      for (const tier of TIERS) {
        const entry = leaderboardsByTier[tier.key][windowDays][slug].find((row) => row.id === project.id);
        if (entry) {
          rankInfo = { tier: tier.key, rank: entry.rank };
          break;
        }
      }
      domainRank[`rising${windowDays}`] = rankInfo;
    }
    // `history` is dropped here rather than carried onto the leaf — it's a
    // per-day series that can run to ~365 entries, and this object is what
    // buildTree embeds directly into the domain page's `<script
    // id="map-data">` payload (see render-page.mjs). It ships separately as
    // this domain's history.json (below), fetched lazily by the detail
    // panel instead of bloating every page load.
    const { history, ...rest } = project;
    // The short domain name rides along on the leaf so the detail panel can
    // name the domain a project ranks in without needing the domain record.
    return { ...rest, domainRank, domainShort: domain.shortName ?? domain.name };
  });

  const tree = buildTree(rankedProjects, { id: slug, name: domain.name });
  const teaser = composeTeaser(
    leaderboardsByTier[DEFAULT_TIER][TEASER_WINDOW_DAYS][slug],
    leaderboardsByTier.climbing[TEASER_WINDOW_DAYS][slug],
    { limit: TEASER_LIMIT }
  );

  mkdirSync(`${DIST_DIR}/${slug}`, { recursive: true });
  mkdirSync(`${DIST_DIR}/embed/${slug}`, { recursive: true });

  // Ships each project's own raw history (already loaded in Pass 1) to the
  // client, keyed by id — the same shape a pre-refactor
  // data/history/<slug>.json had — so the detail panel can fetch it on
  // demand to draw a leaf's star-history sparkline, unchanged.
  const historyBlob = {};
  for (const project of domain.projects) historyBlob[project.id] = project.history ?? [];
  writeFileSync(`${DIST_DIR}/${slug}/history.json`, JSON.stringify(historyBlob));

  writeFileSync(
    `${DIST_DIR}/${slug}/index.html`,
    renderDomainPage(domain, tree, {
      embed: false,
      defaultOgImage: DEFAULT_OG_IMAGE,
      siteUrl: SITE_URL,
      basePath: BASE_PATH,
      teaser,
      categoryGrowth: categoryGrowthBySlug[slug],
      momentumWindowDays: MOMENTUM_WINDOW_DAYS,
      topTags: domainTopTagsBySlug[slug],
      risingTags: domainRisingTagsBySlug[slug],
    })
  );
  writeFileSync(
    `${DIST_DIR}/embed/${slug}/index.html`,
    renderDomainPage(domain, tree, { embed: true, defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
  );

  // One page per top-level category (e.g. `/data-science/nlp/`) — the
  // same domain treemap/tree, pre-zoomed to that category (see
  // renderDomainPage's `initialIdPath`), giving categories their own
  // stable, shareable URL where today they're only addressable via
  // client-side zoom-state query params (issue #99). Reuses
  // `categoryGrowthBySlug[slug]` (already computed in Pass 2b) as both
  // the category list to iterate and each category's momentum stat for
  // its page metadata/Follow-toggle baseline.
  for (const category of categoryGrowthBySlug[slug]) {
    // Static hosts (GitHub Pages included) URL-decode a request path
    // before matching it to a file, so the directory written to disk must
    // be the *decoded* name (`category.key` as-is) — writing the
    // percent-encoded form (`categorySlug`'s output) here would leave
    // literal `%` characters in the directory name, which the decoded URL
    // would never match. `categorySlug` is still what builds the URL
    // itself (used inside `renderDomainPage` and below for the sitemap
    // entry).
    mkdirSync(`${DIST_DIR}/${slug}/${category.key}`, { recursive: true });
    writeFileSync(
      `${DIST_DIR}/${slug}/${category.key}/index.html`,
      renderDomainPage(domain, tree, {
        embed: false,
        defaultOgImage: DEFAULT_OG_IMAGE,
        siteUrl: SITE_URL,
        basePath: BASE_PATH,
        teaser,
        categoryGrowth: categoryGrowthBySlug[slug],
        momentumWindowDays: MOMENTUM_WINDOW_DAYS,
        topTags: domainTopTagsBySlug[slug],
        risingTags: domainRisingTagsBySlug[slug],
        initialIdPath: [category.key],
        category,
      })
    );
    categoryPagePaths.push(`/${slug}/${categorySlug(category.key)}/`);
  }

  domains.push({
    slug,
    name: domain.name,
    shortName: domain.shortName ?? domain.name,
    description: domain.description ?? "",
    growth: domainGrowthByWindow[MOMENTUM_WINDOW_DAYS][slug],
  });
}

// This-week's-signals' "one to watch" and "heating up" need to compare
// percentDelta across every eligible project, not just the top
// LEADERBOARD_LIMIT by score — a small, fast-growing project can rank well
// outside the top 20 on score (which favors absolute gains) while still
// being the best percentDelta overall. A fresh, uncapped call is cheap at
// this repo's scale and keeps LEADERBOARD_LIMIT (the /rising/ page's own
// per-section row count) untouched.
const globalSignalsPool = withEventReason(withPriorWeekDelta(withBreakoutInfo(computeLeaderboard(parsedDomains, { scope: "global", windowDays: TEASER_WINDOW_DAYS, limit: Infinity }))), TEASER_WINDOW_DAYS);
const thisWeeksSignals = pickThisWeeksSignals(globalSignalsPool, {
  spikingPool: withEventReason(computeSpiking(parsedDomains, { scope: "global", limit: Infinity }), SPIKING_WINDOW_DAYS),
});

// One more signals pick per domain, scoped the same uncapped way, so the
// homepage's domain filter can swap to "just this domain's mover/heating
// up/one to watch/breakout/buzz/losing momentum" without leaving the page — same show/hide-by-scope
// pattern /rising/'s own domain filter already uses.
const thisWeeksSignalsByDomain = {};
for (const domain of parsedDomains) {
  const domainSignalsPool = withEventReason(withPriorWeekDelta(withBreakoutInfo(computeLeaderboard(parsedDomains, { scope: domain.slug, windowDays: TEASER_WINDOW_DAYS, limit: Infinity }))), TEASER_WINDOW_DAYS);
  thisWeeksSignalsByDomain[domain.slug] = pickThisWeeksSignals(domainSignalsPool, {
    spikingPool: withEventReason(computeSpiking(parsedDomains, { scope: domain.slug, limit: Infinity }), SPIKING_WINDOW_DAYS),
  });
}

// Loaded before the landing page, which links to the newest archived
// week. Weekly rising archive + RSS feed (issue #99): read every ISO week
// awesomemap-data has persisted (scripts/leaderboard-snapshot.mjs there,
// see that repo's `leaderboard_snapshots` table) and render a browsable
// archive page per week plus a single global feed. Degrades to an empty
// archive/feed — rather than failing the whole build — both when no
// weeks are archived yet (the weekly job hasn't run once yet) and when
// the endpoint doesn't exist yet at all (this PR can ship before its
// awesomemap-data migration/route is deployed there).
let weeklySnapshotWeeks = [];
try {
  weeklySnapshotWeeks = await loadLeaderboardSnapshots();
} catch (err) {
  console.warn(`Skipping the rising archive/RSS feed: /leaderboard-snapshots isn't available yet (${err.message})`);
}
const weeklySnapshots = await Promise.all(weeklySnapshotWeeks.map((w) => loadLeaderboardSnapshot(w.isoWeek)));
// The homepage's "latest weekly recap" link points at the newest archived week.
const latestArchivedWeek = [...weeklySnapshotWeeks].map((w) => w.isoWeek).sort().at(-1) ?? null;

writeFileSync(
  `${DIST_DIR}/index.html`,
  renderLandingPage(domains, {
    defaultOgImage: DEFAULT_OG_IMAGE,
    siteUrl: SITE_URL,
    basePath: BASE_PATH,
    signals: thisWeeksSignals,
    signalsByDomain: thisWeeksSignalsByDomain,
    momentumWindowDays: MOMENTUM_WINDOW_DAYS,
    currentIsoWeek: currentIsoWeek(),
    latestArchivedWeek,
  })
);

mkdirSync(`${DIST_DIR}/rising`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/rising/index.html`,
  renderRisingPage(domains, leaderboardsByTier, {
    defaultOgImage: DEFAULT_OG_IMAGE,
    siteUrl: SITE_URL,
    basePath: BASE_PATH,
  })
);


mkdirSync(`${DIST_DIR}/rising/archive`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/rising/archive/index.html`,
  renderRisingArchivePage(weeklySnapshotWeeks, { defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);
const archivePagePaths = [];
for (const snapshot of weeklySnapshots) {
  mkdirSync(`${DIST_DIR}/rising/archive/${snapshot.isoWeek}`, { recursive: true });
  writeFileSync(
    `${DIST_DIR}/rising/archive/${snapshot.isoWeek}/index.html`,
    renderRisingArchiveWeekPage(snapshot, domains, { defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
  );
  archivePagePaths.push({ path: `/rising/archive/${snapshot.isoWeek}/`, lastmod: new Date(snapshot.generatedAt).toISOString().slice(0, 10) });
}

const risingFeed = buildRisingFeed(weeklySnapshots, { siteUrl: SITE_URL, basePath: BASE_PATH });
if (risingFeed) writeFileSync(`${DIST_DIR}/rising/feed.xml`, risingFeed);

mkdirSync(`${DIST_DIR}/tags`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/tags/index.html`,
  renderTagsIndexPage(globalTopTags, globalRisingTagsByWindow, {
    defaultOgImage: DEFAULT_OG_IMAGE,
    siteUrl: SITE_URL,
    basePath: BASE_PATH,
  })
);

// One page per qualifying global tag (~600 at current data volume),
// sorted by stars descending — the same ranking `computeTopTags` uses,
// just applied here to one tag's own project list rather than across tags.
const tagPagePaths = [];
for (const { tag, projects } of globalTagGroups) {
  const sortedProjects = [...projects].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0));
  const tagGrowth = computeGroupGrowth(sortedProjects, MOMENTUM_WINDOW_DAYS);
  const slug = tagSlug(tag);
  mkdirSync(`${DIST_DIR}/tags/${slug}`, { recursive: true });
  writeFileSync(
    `${DIST_DIR}/tags/${slug}/index.html`,
    renderTagPage(tag, sortedProjects, tagGrowth, {
      defaultOgImage: DEFAULT_OG_IMAGE,
      siteUrl: SITE_URL,
      basePath: BASE_PATH,
      windowDays: MOMENTUM_WINDOW_DAYS,
    })
  );
  // A sitemap must not list a page that asks not to be indexed.
  if (isTagPageIndexed(sortedProjects.length)) tagPagePaths.push(`/tags/${slug}/`);
}

// Pass 4: render one canonical page per project — see the project-pages
// design spec. Reuses the same last-write-wins dedup already computed
// above for global tag groups (`allProjectsWithDomain`), so a project
// curated into more than one domain gets exactly one page, attributed to
// whichever domain won that dedup.
mkdirSync(`${DIST_DIR}/projects`, { recursive: true });
const projectPagePaths = [];

// Each project's star rank within its own category, for its README badge.
// Iterates domains in the same order allProjectsWithDomain's dedup did, so
// a project curated into more than one domain is ranked within the same
// domain's category its page names (last write wins in both).
const categoryRankById = new Map();
for (const domain of parsedDomains) {
  for (const [id, rank] of computeCategoryRanks(domain.projects)) categoryRankById.set(id, rank);
}

// Each project's best rank across every archived week, the badge's
// fallback once a live rank lapses. Empty when the archive isn't
// available, in which case badges skip straight to growth.
const domainShortBySlug = Object.fromEntries(domains.map((domain) => [domain.slug, domain.shortName]));
const peakRankById = bestArchivedRanks(weeklySnapshots, { knownScopes: new Set(["global", ...Object.keys(domainShortBySlug)]) });

/** A project's `{ tier, rank }` on its domain's 7-day Rising leaderboard (any tier), or null — the badge's strongest claim. */
function risingRankFor(project) {
  for (const tier of TIERS) {
    const entry = leaderboardsByTier[tier.key][TEASER_WINDOW_DAYS][project.domainSlug]?.find((row) => row.id === project.id);
    if (entry) return { tier: tier.key, rank: entry.rank };
  }
  return null;
}

const similarById = computeSimilarProjects(allProjectsWithDomain);
const compareRecords = [];
for (const project of allProjectsWithDomain) {
  const idParts = project.id.split("/");
  if (idParts.length !== 2 || idParts.some((part) => !/^[A-Za-z0-9._-]+$/.test(part))) {
    throw new Error(`project "${project.id}": "id" must be a GitHub "owner/repo" shorthand to build its /projects/ page`);
  }

  const categoryEntry = categoryGrowthBySlug[project.domainSlug]?.find((category) => category.key === project.path[0]);
  const signal = explainSignal({
    growthByWindow: project.growth,
    hasEnoughHistory: project.hasEnoughHistory,
    categoryGrowth7d: categoryEntry?.growth,
    categoryName: categoryEntry?.key,
  });
  const historySeries = sortedHistory(project.history);
  const eventsSeries = sortedEvents(project.events);
  compareRecords.push(buildCompareRecord(project, { historySeries, signalHeadline: signal.headline }));

  // `allProjectsWithDomain` already carries `domainSlug`/`domainShort`
  // (see the dedup pass above) — `domainShort` is already `domain.shortName
  // ?? domain.name`, so there's no need to look the domain back up in
  // `domains` just to re-derive the same fallback.
  mkdirSync(`${DIST_DIR}/projects/${project.id}`, { recursive: true });
  writeFileSync(
    `${DIST_DIR}/projects/${project.id}/index.html`,
    renderProjectPage(project, {
      domain: { slug: project.domainSlug, shortName: project.domainShort },
      signal,
      historySeries,
      eventsSeries,
      similar: similarById.get(project.id),
      defaultOgImage: DEFAULT_OG_IMAGE,
      siteUrl: SITE_URL,
      basePath: BASE_PATH,
    })
  );
  const badgeClaim = pickBadgeClaim({
    risingRank: risingRankFor(project),
    peakRank: peakRankById.get(project.id),
    growth7d: { ...project.growth[`rising${TEASER_WINDOW_DAYS}`], hasEnoughHistory: project.hasEnoughHistory[`rising${TEASER_WINDOW_DAYS}`] },
    categoryRank: categoryRankById.get(project.id),
    categoryName: project.path[0],
    domainShort: project.domainShort,
    domainShortBySlug,
  });
  writeFileSync(`${DIST_DIR}/projects/${project.id}/badge.svg`, renderBadgeSvg(badgeClaim));
  writeFileSync(`${DIST_DIR}/projects/${project.id}/badge.json`, JSON.stringify(buildShieldsEndpoint(badgeClaim)));
  projectPagePaths.push(`/projects/${project.id}/`);
}

// Cross-domain lookup index for the /compare/ page — one file for the
// whole site, built from data already collected during Pass 4 above (see
// compare-index.mjs).
writeFileSync(`${DIST_DIR}/compare-index.json`, JSON.stringify(buildCompareIndex(compareRecords)));

mkdirSync(`${DIST_DIR}/compare`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/compare/index.html`,
  renderComparePage({ defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);

mkdirSync(`${DIST_DIR}/search`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/search/index.html`,
  renderSearchPage({ defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);

mkdirSync(`${DIST_DIR}/submit`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/submit/index.html`,
  renderSubmitPage({ domains, defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);

mkdirSync(`${DIST_DIR}/methodology`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/methodology/index.html`,
  renderMethodologyPage({ defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);

mkdirSync(`${DIST_DIR}/contact`, { recursive: true });
writeFileSync(
  `${DIST_DIR}/contact/index.html`,
  renderContactPage({ defaultOgImage: DEFAULT_OG_IMAGE, siteUrl: SITE_URL, basePath: BASE_PATH })
);

cpSync(`${APP_DIR}/shared`, `${DIST_DIR}/shared`, { recursive: true });
cpSync(`${APP_DIR}/vendor`, `${DIST_DIR}/vendor`, { recursive: true });
copyFileSync(`${APP_DIR}/og-default.png`, `${DIST_DIR}/og-default.png`);
copyFileSync(`${APP_DIR}/favicon.svg`, `${DIST_DIR}/favicon.svg`);
copyFileSync(`${APP_DIR}/favicon-32.png`, `${DIST_DIR}/favicon-32.png`);
copyFileSync(`${APP_DIR}/apple-touch-icon.png`, `${DIST_DIR}/apple-touch-icon.png`);
if (CNAME) writeFileSync(`${DIST_DIR}/CNAME`, `${CNAME}\n`);

const sitemap = buildSitemap(domains.map((d) => d.slug), {
  siteUrl: SITE_URL,
  basePath: BASE_PATH,
  lastmod: new Date().toISOString().slice(0, 10),
  extraPaths: [
    "/tags/",
    "/compare/",
    "/search/",
    "/submit/",
    "/methodology/",
    "/contact/",
    "/rising/archive/",
    ...tagPagePaths,
    ...projectPagePaths,
    ...categoryPagePaths,
    ...archivePagePaths,
  ],
});
if (sitemap) writeFileSync(`${DIST_DIR}/sitemap.xml`, sitemap);
writeFileSync(`${DIST_DIR}/robots.txt`, buildRobots({ siteUrl: SITE_URL, basePath: BASE_PATH }));

console.log(`Generated ${domains.length} domain(s) into ${DIST_DIR}/`);
