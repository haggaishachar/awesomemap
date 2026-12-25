import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSimilarProjects } from "../scripts/similar-projects.mjs";

const project = (id, { tags = [], category = "A", domainSlug = "d", weight = 100 } = {}) => ({ id, name: id, tags, path: [category], domainSlug, weight });
const ids = (similar, id) => similar.get(id).map((p) => p.id);

test("computeSimilarProjects ranks a rare shared tag above a common one", () => {
  const filler = ["f1", "f2", "f3", "f4"].map((name) => project(`x/${name}`, { tags: ["python"], category: name }));
  const similar = computeSimilarProjects([
    project("x/me", { tags: ["python", "vector-db"], category: "me" }),
    project("x/rare", { tags: ["vector-db"], category: "rare" }),
    ...filler,
  ]);
  assert.equal(ids(similar, "x/me")[0], "x/rare");
  assert.equal(ids(similar, "x/me").length, 5);
});

test("computeSimilarProjects falls back to the same category, nearest in stars first, never itself", () => {
  const similar = computeSimilarProjects([
    project("x/me", { weight: 100 }),
    project("x/giant", { weight: 100000 }),
    project("x/peer", { weight: 120 }),
    project("x/other-domain", { domainSlug: "e" }),
    project("x/other-category", { category: "B" }),
  ]);
  assert.deepEqual(ids(similar, "x/me"), ["x/peer", "x/giant"]);
  assert.deepEqual(ids(similar, "x/other-domain"), []);
});

test("computeSimilarProjects ignores stopword tags and respects the limit", () => {
  const stopword = computeSimilarProjects([project("x/a", { tags: ["awesome"], category: "1" }), project("x/b", { tags: ["awesome"], category: "2" })]);
  assert.deepEqual(ids(stopword, "x/a"), []);
  const many = computeSimilarProjects(Array.from({ length: 10 }, (_, i) => project(`x/${i}`)), { limit: 3 });
  assert.equal(many.get("x/0").length, 3);
});

test("computeSimilarProjects copes with missing or zero stars", () => {
  const similar = computeSimilarProjects([project("x/a", { weight: null }), project("x/b", { weight: 0 }), project("x/c")]);
  assert.deepEqual(ids(similar, "x/a"), ["x/b", "x/c"]);
});
