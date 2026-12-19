import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectJudges } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-demand.mjs";
import { continuationOf, independenceOf } from "../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-judgment.mjs";

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

const family = (familyIdentity, modelIdentity, extra = {}) => ({
  modelIdentity, familyIdentity, source: "catalog", mappingVersion: "1", status: "known", ...extra,
});

const seat = (id, rank, familyIdentity, extra = {}) => ({
  id,
  lineage: `session-${id}`,
  eligible: true,
  independence: { eligible: true, reason: "independent" },
  availability: "ready",
  family: familyIdentity === null ? null : family(familyIdentity, `model-${id}`),
  rank,
  expertise: [],
  ...extra,
});

/** The worked A41 roster, with optional changes per seat. */
const roster = ({ one, two, three } = {}) => [
  seat("one", 1, "F1", one), seat("two", 2, "F1", two), seat("three", 3, "F2", three),
];

const strictly = (extra) => ({ distinctFamilies: false, differsFromContributors: false, ...extra });
const DISTINCT = strictly({ distinctFamilies: true });
const PRODUCER_F1 = [family("F1", "model-producer")];

const request = (changes = {}) => ({
  count: 2, width: 3, seats: roster(), named: [], requiredExpertise: [],
  strict: strictly(), contributors: [], priorJudges: [], ...changes,
});

/** Inputs are frozen, so any mutation throws. */
const select = (changes) => selectJudges(deepFreeze(request(changes)));
const idsOf = (result) => result.chosen.map((judge) => judge.id);

function assertChosen(result, ids, disclosures = []) {
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.held, false);
  assert.deepEqual(idsOf(result), ids);
  assert.deepEqual(result.disclosures, disclosures);
}

function assertHold(result, reason, kind) {
  assert.deepEqual([result.ok, result.held, result.reason, result.kind], [false, true, reason, kind]);
  assert.deepEqual(result.chosen, []);
  return result;
}

describe("family preference (A41)", () => {
  const unknownThird = roster({ three: { family: null } });
  const selected = [
    ["width 3 prefers two families", {}, ["one", "three"], []],
    ["width 2 is not widened", { width: 2 }, ["one", "two"], ["reduced_diversity"]],
    ["owner names win", { named: ["one", "two"] }, ["one", "two"], ["concentration"]],
    ["strict diversity is met", { strict: DISTINCT }, ["one", "three"], []],
    ["an alias is not a family", { seats: roster({ three: { family: family("F1", "model-one") } }) },
      ["one", "two"], ["reduced_diversity"]],
    ["an unknown family is not a hold", { seats: unknownThird }, ["one", "two"], ["unconfirmed_diversity"]],
    ["rank decides when every family is unknown",
      { seats: roster({ one: { family: null }, two: { family: null }, three: { family: null } }) },
      ["one", "two"], ["unconfirmed_diversity"]],
    ["a busy preferred seat is queued", { seats: roster({ three: { availability: "busy" } }) }, ["one", "three"], ["queued"]],
  ];
  for (const [name, changes, ids, disclosures] of selected) {
    it(name, () => assertChosen(select(changes), ids, disclosures));
  }

  it("holds when strict diversity is unmet or incompatible", () => {
    const narrow = assertHold(select({ strict: DISTINCT, width: 2 }), "strict_constraint_unmet", "missing");
    assert.deepEqual(narrow.pool, ["one", "two"]);
    assertHold(select({ strict: DISTINCT, seats: unknownThird }), "strict_constraint_unmet", "missing");
    const named = { strict: DISTINCT, named: ["one", "two"] };
    assertHold(select(named), "strict_diversity_conflicts_with_locks", "conflict");
    assertHold(select({ ...named, named: ["three"], seats: unknownThird }), "strict_diversity_unproven", "missing");
  });

  it("records the request, pool, width, and family evidence", () => {
    const result = select({ width: 2 });
    assert.deepEqual(result.pool, ["one", "two"]);
    assert.equal(result.width, 2);
    assert.equal(result.request.count, 2);
    assert.equal(result.chosen[0].family, "F1");
    assert.equal(result.chosen[0].familyEvidence.source, "catalog");
  });

  it("treats disputed or incomparable family evidence as unknown", () => {
    for (const evidence of [
      family("F2", "model-one"),
      family("F2", "model-three", { mappingVersion: "2" }),
      family("F2", "model-three", { status: "conflicting" }),
      family("F2", "model-three", { source: undefined }),
      "F2",
    ]) {
      const seats = roster({ three: { family: evidence } });
      assertChosen(select({ seats }), ["one", "two"], ["unconfirmed_diversity"]);
      assertHold(select({ seats, strict: DISTINCT }), "strict_constraint_unmet", "missing");
    }
  });
});

describe("contributors", () => {
  const single = (changes) => select({ count: 1, ...changes });
  const DIFFERENT = strictly({ differsFromContributors: true });

  it("prefers a judge known to differ from every contributor", () => {
    assertChosen(single({ contributors: PRODUCER_F1 }), ["three"]);
    assertChosen(single({ contributors: PRODUCER_F1, width: 2 }), ["one"], ["shares_contributor_family"]);
    assertChosen(single({ contributors: null }), ["one"], ["contributor_difference_unconfirmed"]);
    // One contributor of unknown family means no judge is proven to differ.
    assertChosen(single({ contributors: [...PRODUCER_F1, null] }), ["one"], ["shares_contributor_family"]);
  });

  it("holds when a strict difference is unmet or unproven", () => {
    const strict = { contributors: PRODUCER_F1, strict: DIFFERENT };
    assertChosen(single(strict), ["three"]);
    assertHold(single({ ...strict, width: 2 }), "strict_constraint_unmet", "missing");
    assertHold(single({ ...strict, contributors: null }), "strict_constraint_unmet", "missing");
    assertHold(single({ ...strict, named: ["one"] }), "strict_difference_conflicts_with_locks", "conflict");
    assertHold(single({ ...strict, contributors: null, named: ["one"] }), "strict_difference_unproven", "missing");
  });

  it("removes a judge that contributed before applying preference", () => {
    const independence = independenceOf({
      contributions: [{ lineage: "session-one", subject: "v1", kind: "authored" }], judgeLineage: "session-one", subject: "v1",
    });
    const result = select({ seats: roster({ one: { independence } }) });
    assertChosen(result, ["two", "three"]);
    assert.deepEqual(result.removed, [{ id: "one", reason: "judge_contributed" }]);
  });
});

describe("locks and shortages", () => {
  it("never substitutes for a named seat", () => {
    const unavailable = roster({ one: { availability: "unavailable" } });
    const held = assertHold(select({ named: ["one"], seats: unavailable }), "named_seat_cannot_run", "missing");
    assert.deepEqual(held.affected, [{ id: "one", reason: "unavailable" }]);
    assert.deepEqual(select({ named: ["four"] }).affected, [{ id: "four", reason: "not_listed" }]);
    assertHold(select({ named: ["three"], width: 2 }), "locked_seat_outside_width", "conflict");
    assertHold(select({ named: ["one", "two"], count: 1 }), "locks_exceed_count", "conflict");
    // An unavailable seat that nobody named may be replaced.
    assertChosen(select({ seats: unavailable }), ["two", "three"]);
  });

  it("reports a shortage instead of reducing the count", () => {
    const held = assertHold(select({ width: 1 }), "judge_shortage", "missing");
    assert.deepEqual(held.shortage, { required: 2, eligible: 1 });
  });

  it("covers required expertise before family and rank", () => {
    const expert = (...expertise) => ({ expertise });
    const needs = (requiredExpertise, seats, extra) => select({ requiredExpertise, seats: roster(seats), ...extra });
    assertChosen(needs(["security"], { two: expert("security") }), ["two", "three"]);
    assertChosen(needs(["security", "storage"], { one: expert("security"), two: expert("storage") }),
      ["one", "two"], ["reduced_diversity"]);
    const missing = assertHold(needs(["security"], { three: expert("security") }, { width: 2 }), "required_expertise_missing", "missing");
    assert.deepEqual(missing.missingExpertise, ["security"]);
    const split = { one: expert("security"), two: expert("storage") };
    assertHold(needs(["security", "storage"], split, { count: 1 }), "requirements_incompatible", "conflict");
    assertHold(needs(["storage"], split, { count: 1, named: ["one"] }), "requirements_incompatible", "conflict");
  });
});

describe("queue and fallback", () => {
  const busy = (wait, extra = {}) => ({ availability: "busy", wait, ...extra });

  it("queues a busy seat until a recorded reason permits fallback", () => {
    for (const wait of [undefined, { finishTime: null }, { limitPassed: "yes" }, { holderState: "uncertain" },
      { holderState: "uncertain", holderActive: true }, { holderActive: false }]) {
      const result = select({ seats: roster({ three: busy(wait) }) });
      assertChosen(result, ["one", "three"], ["queued"]);
      assert.equal(result.chosen[1].status, "queued");
      assert.deepEqual(result.fallbacks, []);
    }
    for (const [wait, reason] of [
      [{ limitPassed: true }, "owner_wait_limit_passed"],
      [{ ownerChoseFallback: true }, "owner_chose_fallback"],
      [{ holderActive: false, holderState: "externally_held" }, "slot_holder_inactive"],
    ]) {
      const result = select({ seats: roster({ three: busy(wait) }) });
      assertChosen(result, ["one", "two"], ["reduced_diversity", "fallback_used"]);
      assert.deepEqual(result.fallbacks, [{ preferred: "three", used: "two", reason }]);
    }
  });

  it("keeps the queue for named seats, strict constraints, and missing alternatives", () => {
    const passed = { limitPassed: true };
    const three = busy(passed, { expertise: ["security"] });
    const seats = roster({ three });
    for (const changes of [
      { seats, named: ["three"] },
      { seats, strict: DISTINCT },
      { seats, requiredExpertise: ["security"] },
      { seats: roster({ two: { availability: "unavailable" }, three }) },
      { seats: roster({ two: busy(passed), three }) },
    ]) {
      const result = select(changes);
      assertChosen(result, ["one", "three"], ["queued"]);
      assert.deepEqual(result.fallbacks, []);
    }
  });

  it("replaces only the seat whose wait may end", () => {
    const seats = [...roster({ one: busy(undefined), three: busy({ limitPassed: true }) }), seat("four", 4, "F2")];
    const result = select({ seats, width: 4 });
    assertChosen(result, ["one", "four"], ["queued", "fallback_used"]);
    assert.deepEqual(result.fallbacks.map(({ preferred, used }) => [preferred, used]), [["three", "four"]]);
  });
});

describe("returning judges (C9.5)", () => {
  const returning = (contributions = []) => {
    const lineage = "session-two";
    return {
      independence: independenceOf({ contributions, judgeLineage: lineage, subject: "v2" }),
      continuation: continuationOf({
        earlierJudgment: { id: "judgment-1", lineage, subjectIdentity: "v1", responsibility: "review" },
        judgeLineage: lineage, responsibility: "review", contributions, subject: "v2",
      }),
    };
  };

  it("locks a compatible returning judge without adding a vote", () => {
    const result = select({ seats: roster({ two: returning() }) });
    assertChosen(result, ["two", "three"]);
    const [judge] = result.chosen;
    assert.deepEqual([judge.lock, judge.continuationRef, judge.addsIndependentLineage], ["returning", "judgment-1", false]);
    assert.equal(result.chosen[1].addsIndependentLineage, true);
    assertHold(select({ seats: roster({ two: returning() }), width: 1, count: 1 }), "locked_seat_outside_width", "conflict");
  });

  it("does not lock a judge that contributed or cannot reference its earlier judgment", () => {
    const contributed = returning([{ lineage: "session-two", subject: "v2", kind: "adopted_repair" }]);
    const unreferenced = { continuation: { allowed: true } };
    for (const [two, reason] of [[contributed, "judge_contributed"], [unreferenced, "continuation_incomplete"]]) {
      const result = select({ seats: roster({ two }) });
      assertChosen(result, ["one", "three"]);
      assert.deepEqual(result.removed, [{ id: "two", reason }]);
    }
  });

  it("requires a separate lineage for an additional judge", () => {
    const additional = (prior, extra) => select({
      count: 1, seats: roster(), priorJudges: [{ lineage: "session-one", family: prior }], ...extra,
    });
    const result = additional(family("F1", "model-one"));
    assertChosen(result, ["three"]);
    assert.deepEqual(result.removed, [{ id: "one", reason: "lineage_already_counted" }]);
    assertChosen(additional(family("F1", "model-one"), { strict: DISTINCT }), ["three"]);
    assertHold(additional(null, { strict: DISTINCT }), "strict_diversity_unproven", "missing");
    assertHold(additional(null, { named: ["one"] }), "named_seat_cannot_run", "missing");
  });
});

describe("ordinary preference", () => {
  it("uses rank, fit, continuity, readiness, cost, then roster order", () => {
    const better = (first, second) => idsOf(select({
      count: 1, width: 2, seats: [seat("first", 1, "F1", first), seat("second", 1, "F1", second)],
    }))[0];
    assert.equal(better({}, {}), "first");
    assert.equal(better({ cost: 2 }, { cost: 1 }), "second");
    assert.equal(better({}, { cost: 9 }), "second");
    assert.equal(better({ availability: "busy", cost: 1 }, { cost: 2 }), "second");
    assert.equal(better({ continuity: 1, availability: "busy" }, { continuity: 0 }), "first");
    assert.equal(better({ fit: 1, continuity: 1 }, { fit: 2 }), "second");
    assert.equal(better({ rank: 2, fit: 9 }, { fit: 1 }), "second");
    assert.equal(better({ rank: undefined }, { rank: 50 }), "second");
  });

  it("matches an exhaustive search on small pools", () => {
    let state = 7;
    const random = (limit) => {
      state = (state * 48271) % 2147483647;
      return state % limit;
    };
    const sorted = (list) => list.toSorted((a, b) => a - b);
    const smaller = (a, b) => {
      const index = a.findIndex((value, position) => value !== b[position]);
      return index >= 0 && a[index] < b[index];
    };
    let selections = 0;
    for (let run = 0; run < 300; run += 1) {
      const seats = Array.from({ length: 1 + random(7) }, (_, index) =>
        seat(`seat-${index}`, random(4), [null, "F1", "F2", "F3"][random(4)], {
          fit: random(2), continuity: 0, cost: 0, expertise: ["security", "storage"].filter(() => random(3) === 0),
        }));
      const count = 1 + random(3);
      const named = random(3) === 0 ? ["seat-0"] : [];
      const requiredExpertise = [[], ["security"], ["security", "storage"]][random(3)];
      const strict = random(3) === 0 ? DISTINCT : strictly();

      let best = null;
      for (let mask = 0; mask < 2 ** seats.length; mask += 1) {
        const indexes = seats.map((_, index) => index).filter((index) => mask & (1 << index));
        const panel = indexes.map((index) => seats[index]);
        const families = panel.map((judge) => judge.family?.familyIdentity).filter(Boolean);
        const distinct = new Set(families).size;
        if (panel.length !== count || !named.every((id) => panel.some((judge) => judge.id === id)) ||
            !requiredExpertise.every((tag) => panel.some((judge) => judge.expertise.includes(tag))) ||
            (strict.distinctFamilies && count > 1 && distinct !== count)) continue;
        const score = [-distinct, -families.filter((name) => name !== "F1").length,
          ...sorted(panel.map((judge) => judge.rank)), ...sorted(panel.map((judge) => -judge.fit)), ...indexes];
        if (!best || smaller(score, best.score)) best = { score, ids: panel.map((judge) => judge.id) };
      }
      const result = select({ count, width: 7, seats, named, requiredExpertise, strict, contributors: PRODUCER_F1 });
      assert.equal(result.ok, best !== null, `run ${run}`);
      assert.deepEqual(idsOf(result).toSorted(), best?.ids ?? [], `run ${run}`);
      selections += Number(result.ok);
    }
    assert.ok(selections > 50 && selections < 300);
  });

  it("handles a pool too large to enumerate", () => {
    const seats = Array.from({ length: 40 }, (_, index) => seat(`seat-${index}`, index, `F${Math.max(0, index - 30)}`));
    const result = select({ count: 20, width: 40, seats });
    const expected = seats.filter((_, index) => index < 11 || index > 30).map((judge) => judge.id);
    assertChosen(result, expected, ["reduced_diversity"]);
  });
});

describe("missing and malformed facts", () => {
  it("holds on a malformed request and names the fields", () => {
    for (const input of [undefined, null, [], "judges", {}]) {
      assertHold(selectJudges(input), "selection_input_invalid", "unknown");
    }
    const twins = [seat("one", 1, "F1"), seat("two", 2, "F1", { lineage: "session-one" })];
    for (const [field, values] of Object.entries({
      count: [0, 1.5, "2", undefined],
      width: [0, undefined],
      seats: [null, [null], [{}], [seat("one", 1, "F1"), seat("one", 2, "F2")], twins],
      named: [undefined, "one", ["one", "one"]],
      requiredExpertise: [undefined, [""], Array.from({ length: 9 }, (_, index) => `tag-${index}`)],
      strict: [undefined, true, { distinctFamilies: true }],
      contributors: [undefined, "F1"],
      priorJudges: [undefined, [{}]],
    })) {
      for (const value of values) {
        const held = assertHold(select({ [field]: value }), "selection_input_invalid", "unknown");
        assert.deepEqual(held.fields, [field]);
      }
    }
  });

  it("removes a seat whose eligibility, lineage, or independence is unproven", () => {
    for (const [one, reason] of [
      [{ eligible: undefined }, "not_eligible"],
      [{ eligible: "true" }, "not_eligible"],
      [{ lineage: undefined }, "judge_lineage_unknown"],
      [{ independence: undefined }, "independence_unproven"],
      [{ independence: { eligible: false, reason: "contribution_history_unknown" } }, "contribution_history_unknown"],
    ]) {
      const result = select({ seats: roster({ one }) });
      assertChosen(result, ["two", "three"]);
      assert.deepEqual(result.removed, [{ id: "one", reason }]);
    }
  });

  it("keeps a seat with unknown readiness but discloses it", () => {
    const result = select({ seats: roster({ one: { availability: undefined } }) });
    assertChosen(result, ["one", "three"], ["readiness_unconfirmed"]);
    assert.equal(result.chosen[0].status, "unconfirmed");
  });
});
