import { test } from "node:test";
import assert from "node:assert/strict";
import { byLevel, canEdit, classChanges, draftRows, levelName } from "../src/myApps.js";

const cls = { id: "c", name: "3/4B", code: "BIRDS34", homePlay: true, students: [{ id: "a", name: "Ava M" }, { id: "b", name: "Ben T" }, { id: "c", name: "Cy R" }] };

test("the editor sends only what changed, and a draft goes back onto the class as it is now", () => {
  const same = { name: "3/4B", code: "BIRDS34", homePlay: true, rows: cls.students, add: [] };
  assert.deepEqual(classChanges(cls, same), {});
  const change = classChanges(cls, { name: " 3/4C ", code: "BIRDS34", homePlay: false, rows: [{ id: "a", name: "Ava N" }, { id: "c", name: "Cy R" }], add: ["Dee"] });
  assert.deepEqual(change, { name: "3/4C", homePlay: false, rename: { a: "Ava N" }, remove: ["b"], add: ["Dee"] });
  // Meanwhile another app added Eli and renamed Cy.
  const now = { ...cls, students: [...cls.students.slice(0, 2), { id: "c", name: "Cy S" }, { id: "e", name: "Eli" }] };
  assert.deepEqual(draftRows(now, change), [{ id: "a", name: "Ava N" }, { id: "c", name: "Cy S" }, { id: "e", name: "Eli" }]);
});

test("the picker groups by year level, the teacher's own first", () => {
  assert.deepEqual([[0], [3, 4], [4], [], null].map(levelName), ["Prep", "Grade 3–4", "Grade 4", "Year level not set", "Year level not set"]);
  const c = (id, levels, mine) => ({ id, name: id, levels, mine });
  assert.deepEqual(byLevel([c("x", []), c("5A", [5], false), c("PA", [0], false), c("3B", [3], true), c("3A", [3], false)]).map(([l, list]) => [l, list.map(k => k.id)]),
    [["Prep", ["PA"]], ["Grade 3", ["3B", "3A"]], ["Grade 5", ["5A"]], ["Year level not set", ["x"]]]);
});

test("only a paid school's admin changes its shared lists", () => {
  assert.equal(canEdit({ myApps: true, shared: true }, { canMake: false }), false);
  assert.equal(canEdit({ myApps: true, shared: true }, { canMake: true }), true);
  assert.equal(canEdit({ name: "an older class" }, { canMake: false }), true);
});
