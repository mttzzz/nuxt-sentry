import * as Sentry from "@sentry/bun";
import { getRequestIP } from "nuxt/server";
export default function userContextPlugin(nitroApp) {
  nitroApp.hooks.hook("request", (hookEvent) => {
    const event = hookEvent;
    const user = event.context.user;
    const ip = getRequestIP(event, { xForwardedFor: true }) ?? void 0;
    if (user?.id) {
      Sentry.setUser({
        id: user.id,
        email: user.email,
        username: user.name ?? void 0,
        ip_address: ip
      });
    } else if (ip) {
      Sentry.setUser({ ip_address: ip });
    }
  });
  nitroApp.hooks.hook("response", () => {
    Sentry.setUser(null);
  });
}
