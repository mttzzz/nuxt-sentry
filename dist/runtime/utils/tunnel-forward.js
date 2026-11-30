import { enrichEnvelope } from "./enrich-envelope.js";
export async function forwardEnvelope(rawBody, input) {
  const { ingestUrl, ip, user, fetchImpl = fetch } = input;
  const body = enrichEnvelope(rawBody, {
    ip,
    user: {
      id: user?.id,
      email: user?.email,
      username: user?.name ?? void 0
    }
  });
  try {
    const response = await fetchImpl(ingestUrl, {
      /* Buffer типизирован над ArrayBufferLike, BodyInit ждёт ArrayBufferView<ArrayBuffer>;
         Buffer из arrayBuffer()/Buffer.concat всегда лежит на ArrayBuffer, не на SharedArrayBuffer. */
      body,
      headers: {
        "Content-Type": "application/x-sentry-envelope"
      },
      method: "POST"
    });
    return { status: response.status };
  } catch {
    return { status: 200, tunnelError: true };
  }
}
