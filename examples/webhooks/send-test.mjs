// Posts two deliveries to the server, signed the way DroidHub signs them: one
// as signed, one changed after signing. Expect 200, then 400.
import { createHmac } from "node:crypto";

const url = process.env.WEBHOOK_URL ?? `http://localhost:${process.env.PORT ?? 3000}/webhooks/droidhub`;
const secret = process.env.DROIDHUB_WEBHOOK_SECRET;

const body = JSON.stringify({
  id: "evt_example",
  type: "participant.joined",
  createdAt: new Date().toISOString(),
  data: { streamId: "room_example", identity: "viewer-1", name: null, kind: "peer" },
});
// Hex HMAC-SHA256 of the raw body, keyed with the endpoint's secret.
const signature = createHmac("sha256", secret).update(body).digest("hex");

for (const [label, sent] of [
  ["signed", body],
  ["tampered", body.replace("viewer-1", "admin")],
]) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DroidHub-Event": "participant.joined",
      "X-DroidHub-Signature": signature,
    },
    body: sent,
  });
  console.log(`${label}: ${res.status}`);
}
