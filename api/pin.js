import { renderRepoCard } from "../src/cards/repo.js";
import { blacklist } from "../src/common/blacklist.js";
import {
  clampValue,
  CONSTANTS,
  parseBoolean,
  renderError,
} from "../src/common/utils.js";
import { fetchRepo } from "../src/fetchers/repo.js";
import { isLocaleAvailable } from "../src/translations.js";
import { getDefaultPrewarmService } from "../src/prewarm/service.js";

const errorCacheControl = () =>
  `max-age=${CONSTANTS.ERROR_CACHE_SECONDS / 2}, s-maxage=${
    CONSTANTS.ERROR_CACHE_SECONDS
  }, stale-while-revalidate=${CONSTANTS.ONE_DAY}`;

const prewarmCacheControl = (refreshSeconds) =>
  `public, max-age=60, s-maxage=${refreshSeconds}, stale-while-revalidate=${refreshSeconds}`;

/**
 * @param {object} [options] Handler options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @returns {Function} Express handler.
 */
const createPinHandler = ({ prewarmService } = {}) => {
  return async (req, res) => {
    const {
      username,
      repo,
      hide_border,
      title_color,
      icon_color,
      text_color,
      bg_color,
      theme,
      show_owner,
      cache_seconds,
      locale,
      border_radius,
      border_color,
      description_lines_count,
    } = req.query;

    res.setHeader("Content-Type", "image/svg+xml");

    if (blacklist.includes(username)) {
      return res.send(
        renderError("Something went wrong", "This username is blacklisted", {
          title_color,
          text_color,
          bg_color,
          border_color,
          theme,
        }),
      );
    }

    if (locale && !isLocaleAvailable(locale)) {
      return res.send(
        renderError("Something went wrong", "Language not found", {
          title_color,
          text_color,
          bg_color,
          border_color,
          theme,
        }),
      );
    }

    const cardOptions = {
      hide_border: parseBoolean(hide_border),
      title_color,
      icon_color,
      text_color,
      bg_color,
      theme,
      border_radius,
      border_color,
      show_owner: parseBoolean(show_owner),
      locale: locale ? locale.toLowerCase() : null,
      description_lines_count,
    };

    const colorOptions = {
      title_color,
      text_color,
      bg_color,
      border_color,
      theme,
    };

    let service;
    try {
      service = prewarmService ?? getDefaultPrewarmService();
    } catch (err) {
      res.setHeader("Cache-Control", errorCacheControl());
      return res.send(
        renderError("Pre-warm configuration error", err.message, colorOptions),
      );
    }

    const key =
      username && repo ? `${username}/${repo}`.toLowerCase() : undefined;
    const entry = key && service ? service.store.getEntry(key) : undefined;

    if (entry) {
      try {
        const data = service.store.get(key) ?? (await service.store.warm(key));
        res.setHeader(
          "Cache-Control",
          prewarmCacheControl(entry.refreshSeconds),
        );
        return res.send(renderRepoCard(data, cardOptions));
      } catch (err) {
        res.setHeader("Cache-Control", errorCacheControl());
        return res.send(
          renderError(err.message, err.secondaryMessage, colorOptions),
        );
      }
    }

    try {
      const repoData = await fetchRepo(username, repo);

      let cacheSeconds = clampValue(
        parseInt(cache_seconds || CONSTANTS.PIN_CARD_CACHE_SECONDS, 10),
        CONSTANTS.ONE_DAY,
        CONSTANTS.TEN_DAY,
      );
      cacheSeconds = process.env.CACHE_SECONDS
        ? parseInt(process.env.CACHE_SECONDS, 10) || cacheSeconds
        : cacheSeconds;

      res.setHeader(
        "Cache-Control",
        `max-age=${cacheSeconds}, s-maxage=${cacheSeconds}`,
      );

      return res.send(renderRepoCard(repoData, cardOptions));
    } catch (err) {
      res.setHeader("Cache-Control", errorCacheControl());
      return res.send(
        renderError(err.message, err.secondaryMessage, colorOptions),
      );
    }
  };
};

export { createPinHandler };
export default createPinHandler();
