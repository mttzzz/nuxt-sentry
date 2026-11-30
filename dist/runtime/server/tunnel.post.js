import { defineHandler, getRequestIP, setResponseStatus, useRuntimeConfig } from "nuxt/server";
import { tunnelIngestUrl } from "#nuxt-sentry/config";
import { forwardEnvelope } from "../utils/tunnel-forward.js";
export default defineHandler(async (event) => {
  const config = useRuntimeConfig();
  if (config.testMode || process.env.SENTRY_DISABLED === "1") {
    setResponseStatus(event, 204);
    return null;
  }
  const rawBody = Buffer.from(await event.req.arrayBuffer());
  if (rawBody.length === 0) {
    setResponseStatus(event, 400);
    return { error: "Empty request body" };
  }
  const user = event.context.user;
  return forwardEnvelope(rawBody, {
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- tunnelIngestUrl is a build-time string from virtual module, safe as fetch URL
    ingestUrl: tunnelIngestUrl,
    ip: getRequestIP(event, { xForwardedFor: true }) ?? "",
    user
  });
});
