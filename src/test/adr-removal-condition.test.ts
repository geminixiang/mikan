import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { repositoryRoot } from "./doc-targets.js";

const firstRequiredAdr = 37;
const quantity =
  /\d|\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|fifty|hundred)\b/i;
const adrsWrittenWithTheSection = new Set([31, 33, 34, 35, 36]);

function removalConditionProblem(text: string): string | undefined {
  const section = /^## Removal condition\n+([^]*?)(?=\n## |$(?![^]))/m.exec(text)?.[1]?.trim();
  if (section === undefined) return "has no `## Removal condition` section";
  if (/^None: \S/.test(section)) return undefined;
  if (!/\b20\d\d-\d\d-\d\d\b/.test(section)) return "names no date (YYYY-MM-DD) to check it";
  return quantity.test(section.replace(/\b20\d\d-\d\d-\d\d\b/g, ""))
    ? undefined
    : "names no number to check";
}

function adrs(): { number: number; file: string }[] {
  return readdirSync(join(repositoryRoot, "docs/adr"))
    .map((name) => ({ number: Number(/^(\d{4})-/.exec(name)?.[1]), file: `docs/adr/${name}` }))
    .filter(({ number }) => Number.isInteger(number));
}

function problems(numbers: (number: number) => boolean): string[] {
  return adrs()
    .filter(({ number }) => numbers(number))
    .flatMap(({ file }) => {
      const problem = removalConditionProblem(readFileSync(join(repositoryRoot, file), "utf8"));
      return problem ? [`${file} ${problem}`] : [];
    });
}

describe("ADR removal conditions", () => {
  test("recognizes a missing section, a missing date, and a missing number", () => {
    expect(removalConditionProblem("# Add a tool\n\n## Decision\n\nShip it.\n")).toMatch(
      /no `## R/,
    );
    expect(
      removalConditionProblem("## Removal condition\n\nRemove it when nobody uses it.\n"),
    ).toMatch(/no date/);
    expect(
      removalConditionProblem(
        "## Removal condition\n\nChecked on 2027-02-22: if unused, remove.\n",
      ),
    ).toMatch(/no number/);
    expect(removalConditionProblem("## Removal condition\n\nNone:\n")).toMatch(/no date/);
  });

  test("accepts a dated number and an explicit None with its reason", () => {
    expect(
      removalConditionProblem(
        "## Removal condition\n\nChecked on 2027-02-22: fewer than 30 calls in 30 days removes it.\n\n## Consequences\n\nNone.\n",
      ),
    ).toBeUndefined();
    expect(
      removalConditionProblem(
        "## Removal condition\n\nNone: this records a removal, not a feature.\n",
      ),
    ).toBeUndefined();
  });

  test("the ADRs that already state one satisfy the rule", () => {
    expect(problems((number) => adrsWrittenWithTheSection.has(number))).toEqual([]);
  });

  test(`every ADR from ${String(firstRequiredAdr).padStart(4, "0")} on states a removal condition`, () => {
    expect(adrs().length).toBeGreaterThanOrEqual(36);
    expect(
      problems((number) => number >= firstRequiredAdr),
      "A feature is removed when production does not use it: give the number and the date (YYYY-MM-DD) to check it, or write `None: <reason>` for a decision that adds no feature.",
    ).toEqual([]);
  });
});
