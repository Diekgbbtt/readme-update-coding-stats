import express from "express";
import { createPinHandler } from "../api/pin.js";
import langCard from "../api/top-langs.js";
import wakatimeCard from "../api/wakatime.js";

/**
 * @param {object} [options] App options.
 * @param {object} [options.prewarmService] Pre-warm service.
 * @returns {import("express").Express} Express app.
 */
const createApp = ({ prewarmService } = {}) => {
  const app = express();
  const pinHandler = createPinHandler({ prewarmService });
  app.get("/pin", pinHandler);
  app.get("/api/pin", pinHandler);
  app.get("/top-langs", langCard);
  app.get("/api/top-langs", langCard);
  app.get("/wakatime", wakatimeCard);
  app.get("/api/wakatime", wakatimeCard);
  return app;
};

export { createApp };
export default createApp;
