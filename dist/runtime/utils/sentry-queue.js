import * as Sentry from "@sentry/bun";
export async function withSentryConsumer(queueName, job, fn) {
  try {
    return await fn();
  } catch (error) {
    Sentry.captureException(error, {
      tags: { "queue.name": queueName },
      contexts: { job: { id: job.id, name: job.name, attemptsMade: job.attemptsMade } }
    });
    throw error;
  }
}
