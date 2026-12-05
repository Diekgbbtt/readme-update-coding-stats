// @ts-check
import { Card } from "../common/Card.js";
import { I18n } from "../common/I18n.js";
import { icons } from "../common/icons.js";
import {
  encodeHTML,
  flexLayout,
  getCardColors,
  kFormatter,
  measureText,
  parseEmojis,
  wrapTextMultiline,
  iconWithLabel,
  createLanguageNode,
  clampValue,
} from "../common/utils.js";
import { repoCardLocales } from "../translations.js";

const ICON_SIZE = 16;
const DESCRIPTION_LINE_WIDTH = 59;
const DESCRIPTION_MAX_LINES = 3;

/**
 * Retrieves the repository description and wraps it to fit the card width.
 *
 * @param {string} label The repository description.
 * @param {string} textColor The color of the text.
 * @returns {string} Wrapped repo description SVG object.
 */
const getBadgeSVG = (label, textColor) => `
  <g data-testid="badge" class="badge" transform="translate(320, -18)">
    <rect stroke="${textColor}" stroke-width="1" width="70" height="20" x="-12" y="-14" ry="10" rx="10"></rect>
    <text
      x="23" y="-5"
      alignment-baseline="central"
      dominant-baseline="central"
      text-anchor="middle"
      fill="${textColor}"
    >
      ${label}
    </text>
  </g>
`;

/**
 * @typedef {import("../fetchers/types").RepositoryData} RepositoryData Repository data.
 * @typedef {import("./types").RepoCardOptions} RepoCardOptions Repo card options.
 */

/**
 * Renders the repository card in two parts.
 *
 * @param {import("../fetchers/types").RepositoryMetaData} repo Repository metadata.
 * @param {Partial<RepoCardOptions>} options Card options.
 * @returns {{prefix: string, renderSuffix: (data: RepositoryData) => string}} Card parts.
 */
const renderRepoCardParts = (repo, options = {}) => {
  const { name, nameWithOwner, description, isArchived, isTemplate } = repo;
  const {
    hide_border = false,
    title_color,
    icon_color,
    text_color,
    bg_color,
    show_owner = false,
    theme = "default_repocard",
    border_radius,
    border_color,
    locale,
    description_lines_count,
  } = options;

  const lineHeight = 10;
  const header = show_owner ? nameWithOwner : name;
  const descriptionMaxLines = description_lines_count
    ? clampValue(description_lines_count, 1, DESCRIPTION_MAX_LINES)
    : DESCRIPTION_MAX_LINES;

  const desc = parseEmojis(description || "No description provided");
  const multiLineDescription = wrapTextMultiline(
    desc,
    DESCRIPTION_LINE_WIDTH,
    descriptionMaxLines,
  );
  const descriptionLinesCount = description_lines_count
    ? clampValue(description_lines_count, 1, DESCRIPTION_MAX_LINES)
    : multiLineDescription.length;

  const descriptionSvg = multiLineDescription
    .map((line) => `<tspan dy="1.2em" x="25">${encodeHTML(line)}</tspan>`)
    .join("");

  const height =
    (descriptionLinesCount > 1 ? 120 : 110) +
    descriptionLinesCount * lineHeight;

  const i18n = new I18n({
    locale,
    translations: repoCardLocales,
  });

  // returns theme based colors with proper overrides and defaults
  const colors = getCardColors({
    title_color,
    icon_color,
    text_color,
    bg_color,
    border_color,
    theme,
  });

  const card = new Card({
    defaultTitle: header.length > 35 ? `${header.slice(0, 35)}...` : header,
    titlePrefixIcon: icons.contribs,
    width: 400,
    height,
    border_radius,
    colors,
  });

  card.disableAnimations();
  card.setHideBorder(hide_border);
  card.setHideTitle(false);
  card.setCSS(`
    .description { font: 400 13px 'Segoe UI', Ubuntu, Sans-Serif; fill: ${colors.textColor} }
    .gray { font: 400 12px 'Segoe UI', Ubuntu, Sans-Serif; fill: ${colors.textColor} }
    .icon { fill: ${colors.iconColor} }
    .badge { font: 600 11px 'Segoe UI', Ubuntu, Sans-Serif; }
    .badge rect { opacity: 0.2 }
  `);

  const descriptionBody = `
    ${
      isTemplate
        ? getBadgeSVG(i18n.t("repocard.template"), colors.textColor)
        : isArchived
          ? getBadgeSVG(i18n.t("repocard.archived"), colors.textColor)
          : ""
    }

    <text class="description" x="25" y="-5">
      ${descriptionSvg}
    </text>

`;

  const cardParts = card.renderParts(descriptionBody, "");

  /**
   * @param {RepositoryData} data Repository data.
   * @returns {string} Footer and closing tags.
   */
  const renderSuffix = (data) => {
    const footerLangName =
      (data.primaryLanguage && data.primaryLanguage.name) || "Unspecified";
    const footerLangColor =
      (data.primaryLanguage && data.primaryLanguage.color) || "#333";
    const svgLanguage = data.primaryLanguage
      ? createLanguageNode(footerLangName, footerLangColor)
      : "";

    const totalStars = kFormatter(data.starCount);
    const totalForks = kFormatter(data.forkCount);
    const totalAdditions = kFormatter(data.additionsCount);
    const totalDeletions = kFormatter(data.deletionsCount);
    const showZeroLoc = data.additionsCount === 0 && data.deletionsCount === 0;
    const svgStars = iconWithLabel(
      icons.star,
      totalStars,
      "stargazers",
      ICON_SIZE,
    );
    const svgForks = iconWithLabel(
      icons.fork,
      totalForks,
      "forkcount",
      ICON_SIZE,
    );
    const svgAdditions = iconWithLabel(
      icons.add,
      totalAdditions,
      "commitscoladded",
      ICON_SIZE,
      showZeroLoc,
    );
    const svgDeletions = iconWithLabel(
      icons.delete,
      totalDeletions,
      "commitscoldeleted",
      ICON_SIZE,
      showZeroLoc,
    );

    const footer = flexLayout({
      items: [svgLanguage, svgStars, svgForks, svgAdditions, svgDeletions],
      sizes: [
        measureText(footerLangName, 12),
        ICON_SIZE + measureText(`${totalStars}`, 12),
        ICON_SIZE + measureText(`${totalForks}`, 12),
        ICON_SIZE + measureText(`${totalAdditions}`, 12),
        ICON_SIZE + measureText(`${totalDeletions}`, 12),
      ],
      gap: 25,
    }).join("");

    return `    <g transform="translate(30, ${height - 75})">
      ${footer}
    </g>

  ${cardParts.suffix}`;
  };

  return {
    prefix: cardParts.prefix,
    renderSuffix,
  };
};

/**
 * Renders repository card details.
 *
 * @param {RepositoryData} repo Repository data.
 * @param {Partial<RepoCardOptions>} options Card options.
 * @returns {string} Repository card SVG object.
 */
const renderRepoCard = (repo, options = {}) => {
  const parts = renderRepoCardParts(repo, options);
  return parts.prefix + parts.renderSuffix(repo);
};

export { renderRepoCard, renderRepoCardParts };
export default renderRepoCard;
