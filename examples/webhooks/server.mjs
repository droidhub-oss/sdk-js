// Receives DroidHub webhooks and checks each signature before using the event.
import express from "express";
import { DroidHub } from "@droidhub/sdk";

const port = Number(process.env.PORT ?? 3000);
const secret = process.env.DROIDHUB_WEBHOOK_SECRET;
if (!secret) throw new Error("Set DROIDHUB_WEBHOOK_SECRET to the endpoint's signing secret.");

const app = express();

// The signature covers the exact bytes DroidHub sent, so this route reads the
// body raw. A JSON parser in front of it would change what gets checked.
app.post("/webhooks/droidhub", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = await DroidHub.verifyWebhook(req.body, req.get("X-DroidHub-Signature"), secret);
  } catch (err) {
    console.log(`Refused: ${err.message}`);
    return res.sendStatus(400);
  }

  // `type` narrows `data`. A retried delivery carries the same `event.id`.
  switch (event.type) {
    case "stream.live":
      console.log(`Room ${event.data.streamId} is live`);
      break;
    case "stream.ended":
      console.log(`Room ${event.data.streamId} ended`);
      break;
    case "participant.joined":
      console.log(`${event.data.identity} joined room ${event.data.streamId}`);
      break;
    default:
      console.log(`Received ${event.type} (${event.id})`);
  }
  res.sendStatus(200);
});

app.listen(port, "127.0.0.1", () => console.log(`Listening on http://localhost:${port}/webhooks/droidhub`));
