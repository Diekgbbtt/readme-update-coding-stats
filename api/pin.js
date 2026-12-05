import { renderRepoCard, renderRepoCardParts } from "../src/cards/repo.js";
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
import { sendStreamedRepoCard } from "../src/prewarm/stream.js";

const errorCacheControl = () =>
  `max-age=${CONSTANTS.ERROR_CACHE_SECONDS / 2}, s-maxage=${
    CONSTANTS.ERROR_CACHE_SECONDS
  }, stale-while-revalidate=${CONSTANTS.ONE_DAY}`;

const prewarmCacheControl = (refreshSeconds) =>
  `public, max-age=60, s-maxage=${refreshSeconds}, stale-while-revalidate=${refreshSeconds}`;

const streamCacheControl =
  "public, max-age=60, s-maxage=60, stale-while-revalidate=60";

/**
 * @param {object} [options] Handler options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @param {object} [options.streamOptions] Stream options.
 * @returns {Function} Express handler.
 */
const createPinHandler = ({ prewarmService, streamOptions = {} } = {}) => {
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
      const cached = service.store.get(key);
      if (cached) {
        res.setHeader(
          "Cache-Control",
          prewarmCacheControl(entry.refreshSeconds),
        );
        return res.send(renderRepoCard(cached, cardOptions));
      }

      return sendStreamedRepoCard({
        res,
        metaPromise: service.store.warmMeta(key),
        dataPromise: service.store.warm(key),
        renderParts: (meta) => renderRepoCardParts(meta, cardOptions),
        renderError: (err) =>
          renderError(err.message, err.secondaryMessage, colorOptions),
        fullCacheControl: prewarmCacheControl(entry.refreshSeconds),
        streamCacheControl,
        errorCacheControl: errorCacheControl(),
        ...streamOptions,
      });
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
