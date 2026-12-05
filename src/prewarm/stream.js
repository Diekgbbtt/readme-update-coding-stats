// @ts-check

const DEFAULT_FAST_PATH_MS = 1000;
const DEFAULT_HEARTBEAT_MS = 1000;
const DEFAULT_MAX_MS = 55_000;
const HEARTBEAT_CHUNK = "<!-- keep-alive -->\n";

/**
 * @param {Promise<any>} promise Promise to race.
 * @param {number} ms Timeout in milliseconds.
 * @returns {Promise<{status: "fulfilled", value: any} | {status: "rejected", reason: any} | {status: "timeout"}>} Race result.
 */
const raceWithTimeout = (promise, ms) => {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (!settled) {
          settled = true;
          resolve({ status: "timeout" });
        }
      },
      Math.max(0, ms),
    );

    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "fulfilled", value });
        }
      },
      (reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "rejected", reason });
        }
      },
    );
  });
};

/**
 * @param {object} options Writer options.
 * @param {import("express").Response} options.res Response.
 * @param {Promise<any>} options.metaPromise Metadata promise.
 * @param {Promise<any>} options.dataPromise Full data promise.
 * @param {(meta: any) => {prefix: string, renderSuffix: (data: any) => string}} options.renderParts Renderer.
 * @param {(err: Error) => string} options.renderError Error renderer.
 * @param {string} options.fullCacheControl Full response cache header.
 * @param {string} options.streamCacheControl Streamed response cache header.
 * @param {string} options.errorCacheControl Error response cache header.
 * @param {number} [options.fastPathMs] Fast path window.
 * @param {number} [options.heartbeatMs] Heartbeat interval.
 * @param {number} [options.maxMs] Maximum stream duration.
 * @param {Console} [options.logger] Logger.
 * @returns {Promise<"full" | "streamed" | "error" | "aborted">} Response mode.
 */
const sendStreamedRepoCard = async ({
  res,
  metaPromise,
  dataPromise,
  renderParts,
  renderError,
  fullCacheControl,
  streamCacheControl,
  errorCacheControl,
  fastPathMs = DEFAULT_FAST_PATH_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  maxMs = parseInt(process.env.PREWARM_STREAM_MAX_MS || "", 10) ||
    DEFAULT_MAX_MS,
  logger = console,
}) => {
  const deadline = Date.now() + maxMs;
  let heartbeat;
  let closed = false;
  let aborted = false;

  const cleanup = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
  };

  const onClose = () => {
    if (closed || res.writableEnded) {
      return;
    }
    aborted = true;
    cleanup();
  };

  const detach = () => {
    if (typeof res.off === "function") {
      res.off("close", onClose);
    }
  };

  const finish = () => {
    closed = true;
    cleanup();
    detach();
  };

  if (typeof res.on === "function") {
    res.on("close", onClose);
  }

  const sendFull = (body, cacheControl) => {
    res.setHeader("Cache-Control", cacheControl);
    res.send(body);
    finish();
    return "full";
  };

  const sendError = (err) => {
    res.setHeader("Cache-Control", errorCacheControl);
    res.send(renderError(err));
    finish();
    return "error";
  };

  const write = (chunk) => {
    if (aborted || closed) {
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch (err) {
      logger.error?.(`[prewarm] stream write failed: ${err.message}`);
      aborted = true;
      cleanup();
      return false;
    }
  };

  const startStream = () => {
    res.setHeader("Cache-Control", streamCacheControl);
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }
    if (heartbeatMs > 0) {
      heartbeat = setInterval(() => {
        if (!aborted && !closed) {
          write(HEARTBEAT_CHUNK);
        }
      }, heartbeatMs);
      if (typeof heartbeat.unref === "function") {
        heartbeat.unref();
      }
    }
  };

  const endStream = () => {
    if (aborted) {
      finish();
      return;
    }
    try {
      res.end();
    } catch (err) {
      logger.error?.(`[prewarm] stream end failed: ${err.message}`);
    }
    finish();
  };

  const zeroLocData = (meta) => ({
    ...meta,
    additionsCount: 0,
    deletionsCount: 0,
  });

  const [metaRace, dataRace] = await Promise.all([
    raceWithTimeout(metaPromise, fastPathMs),
    raceWithTimeout(dataPromise, fastPathMs),
  ]);

  if (metaRace.status === "rejected") {
    return sendError(metaRace.reason);
  }

  if (metaRace.status === "fulfilled" && dataRace.status === "fulfilled") {
    const parts = renderParts(metaRace.value);
    return sendFull(
      parts.prefix + parts.renderSuffix(dataRace.value),
      fullCacheControl,
    );
  }

  if (metaRace.status === "fulfilled" && dataRace.status === "rejected") {
    const parts = renderParts(metaRace.value);
    return sendFull(
      parts.prefix + parts.renderSuffix(zeroLocData(metaRace.value)),
      streamCacheControl,
    );
  }

  startStream();

  const meta =
    metaRace.status === "fulfilled"
      ? metaRace
      : await raceWithTimeout(metaPromise, Math.max(0, deadline - Date.now()));

  if (meta.status === "rejected") {
    write(renderError(meta.reason));
    endStream();
    return "streamed";
  }

  if (meta.status === "timeout") {
    write(renderError(new Error("Repository metadata timed out")));
    endStream();
    return "streamed";
  }

  const parts = renderParts(meta.value);
  if (!write(parts.prefix)) {
    finish();
    return "aborted";
  }

  const final =
    dataRace.status === "fulfilled" || dataRace.status === "rejected"
      ? dataRace
      : await raceWithTimeout(dataPromise, Math.max(0, deadline - Date.now()));

  if (final.status === "fulfilled") {
    write(parts.renderSuffix(final.value));
  } else {
    const reason =
      final.status === "rejected"
        ? final.reason
        : new Error("Repository LOC timed out");
    logger.error?.(`[prewarm] stream closed with zero LOC: ${reason.message}`);
    write(parts.renderSuffix(zeroLocData(meta.value)));
  }

  endStream();
  return "streamed";
};

export { sendStreamedRepoCard, raceWithTimeout };
export default sendStreamedRepoCard;
