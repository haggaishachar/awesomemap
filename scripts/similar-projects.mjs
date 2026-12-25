import { buildTagGroups } from "./tag-growth.mjs";

/** How many similar projects a project page links to. */
export const SIMILAR_LIMIT = 6;

/**
 * Picks each project's most similar projects, for the "Similar projects"
 * links on its page. Returns a Map of project id -> projects, best first.
 *
 * Two signals count, compared in this order:
 *
 * 1. Shared tags, each weighted by rarity (log of total projects over the
 *    projects carrying it), so sharing `vector-database` says far more than
 *    sharing `python`. Tags come from `buildTagGroups`, so the stopword and
 *    self-referential rules match the /tags/ pages.
 * 2. The same category in the same domain, worth SAME_CATEGORY_SCORE. This
 *    is also what gives a project without any shared tag its neighbors.
 *
 * Ties break on how close the star counts are rather than on who has the
 * most stars: otherwise every untagged project in a category would link to
 * the same few leaders. Then on id, so builds are deterministic.
 *
 * `projects` must be deduped by id (generate.mjs's `allProjectsWithDomain`)
 * and carry `domainSlug`.
 */
export function computeSimilarProjects(projects, { limit = SIMILAR_LIMIT } = {}) {
  const tagGroupsById = new Map(projects.map((project) => [project.id, []]));
  for (const { projects: members } of buildTagGroups(projects)) {
    const group = { members, score: Math.log(projects.length / members.length) };
    for (const member of members) tagGroupsById.get(member.id).push(group);
  }

  const categoryKey = (project) => JSON.stringify([project.domainSlug, project.path?.[0] ?? null]);
  const byCategory = new Map();
  for (const project of projects) {
    const key = categoryKey(project);
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key).push(project);
  }

  const similarById = new Map();
  for (const project of projects) {
    const scores = new Map();
    const add = (members, score) => {
      for (const member of members) {
        if (member !== project) scores.set(member, (scores.get(member) ?? 0) + score);
      }
    };
    for (const group of tagGroupsById.get(project.id)) add(group.members, group.score);
    add(byCategory.get(categoryKey(project)), SAME_CATEGORY_SCORE);

    const distance = (other) => Math.abs(Math.log((other.weight || 1) / (project.weight || 1)));
    similarById.set(
      project.id,
      [...scores]
        .map(([other, score]) => ({ other, score, distance: distance(other) }))
        .sort((a, b) => b.score - a.score || a.distance - b.distance || a.other.id.localeCompare(b.other.id))
        .slice(0, limit)
        .map(({ other }) => other)
    );
  }
  return similarById;
}

/** What sharing a category is worth: about one tag carried by 1 in 20 projects (log 20 ≈ 3). */
const SAME_CATEGORY_SCORE = 3;
