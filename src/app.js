import express from "express";
import { createPinHandler } from "../api/pin.js";
import langCard from "../api/top-langs.js";
import wakatimeCard from "../api/wakatime.js";

/**
 * @param {object} [options] App options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @param {object} [options.streamOptions] Stream options.
 * @returns {import("express").Express} Express app.
 */
const createApp = ({ prewarmService, streamOptions } = {}) => {
  const app = express();
  app.get("/pin", createPinHandler({ prewarmService, streamOptions }));
  app.get("/top-langs", langCard);
  app.get("/wakatime", wakatimeCard);
  return app;
};

export { createApp };
export default createApp;
