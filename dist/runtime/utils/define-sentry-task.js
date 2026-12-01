import { defineTask } from "nitro/task";
import { createLogger } from "./logger.js";
export async function runSentryTaskBody({
  meta,
  run,
  logger
}) {
  try {
    const data = await run();
    return { result: "success", ...data };
  } catch (error) {
    logger.error(`Task ${meta.name} failed`, error);
    return {
      result: "error",
      message: error instanceof Error ? error.message : String(error)
    };
  }
}
export function defineSentryTask(opts) {
  const { name, description } = opts.meta;
  const logger = createLogger(`task:${name}`);
  return defineTask({
    meta: { name, description },
    async run() {
      return runSentryTaskBody({
        meta: { name },
        run: () => opts.run({ logger }),
        logger
      });
    }
  });
}
