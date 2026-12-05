import { expect, it, describe } from "@jest/globals";
import { Card } from "../src/common/Card.js";
import { renderRepoCard, renderRepoCardParts } from "../src/cards/repo.js";

const repo = {
  name: "AIRTHE",
  nameWithOwner: "Diekgbbtt/AIRTHE",
  description: "A pre-warmed repository",
  primaryLanguage: { color: "#f1e05a", id: "lang-id", name: "JavaScript" },
  isArchived: false,
  isTemplate: false,
  starCount: 42,
  forkCount: 7,
  additionsCount: 2200,
  deletionsCount: 220,
};

const optionSets = [
  {},
  { show_owner: true },
  { theme: "dark" },
  { description_lines_count: 1 },
  { hide_border: true, border_radius: 10 },
];

describe("renderRepoCardParts", () => {
  for (const options of optionSets) {
    it(`matches renderRepoCard for ${JSON.stringify(options)}`, () => {
      const parts = renderRepoCardParts(repo, options);

      expect(parts.prefix + parts.renderSuffix(repo)).toBe(
        renderRepoCard(repo, options),
      );
    });
  }

  it("splits the description from the footer", () => {
    const parts = renderRepoCardParts(repo);

    expect(parts.prefix).toContain("A pre-warmed repository");
    expect(parts.prefix).not.toContain("commitscoladded");
    expect(parts.renderSuffix(repo)).toContain("commitscoladded");
    expect(parts.renderSuffix(repo)).toContain("</svg>");
  });

  it("renders a zero LOC suffix", () => {
    const parts = renderRepoCardParts(repo);
    const suffix = parts.renderSuffix({
      ...repo,
      additionsCount: 0,
      deletionsCount: 0,
    });

    expect(suffix).toContain("commitscoladded");
    expect(suffix).toMatch(/>0</);
  });
});

describe("Card.renderParts", () => {
  it("matches the monolithic render", () => {
    const card = new Card({
      width: 400,
      height: 120,
      colors: {
        titleColor: "#ffffff",
        textColor: "#ffffff",
        iconColor: "#ffffff",
        bgColor: "#000000",
        borderColor: "#000000",
      },
    });

    const parts = card.renderParts("body", "");

    expect(parts.prefix + parts.suffix).toBe(card.render("body"));
  });
});
