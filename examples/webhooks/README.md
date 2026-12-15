# Webhooks

An Express server that receives DroidHub webhooks and verifies each one with
`DroidHub.verifyWebhook` before it uses the event.

DroidHub signs every delivery with the endpoint's secret: the
`X-DroidHub-Signature` header is the hex HMAC-SHA256 of the raw request body.
The route reads the body with `express.raw()`, because parsing it as JSON
first would change the bytes the signature covers.

## Run

You need Node 20 or later.

```sh
# Once, from the repository root: installs and builds the SDK
npm install

cd examples/webhooks
npm install
DROIDHUB_WEBHOOK_SECRET=whsec_… npm start
```

Check it without DroidHub: `send-test.mjs` signs a sample event with the same
secret and posts it twice, once as signed and once changed after signing.

```sh
DROIDHUB_WEBHOOK_SECRET=whsec_… npm run send-test
# signed: 200
# tampered: 400
```

## Receive real events

DroidHub delivers to public HTTPS URLs only. To receive events on your
machine, expose the port with a tunnel, then register the tunnel's URL in the
console or with the SDK and keep the secret it returns:

```js
const endpoint = await dh.org.webhooks.create({
  url: "https://your-tunnel.example.com/webhooks/droidhub",
  events: ["stream.live", "stream.ended", "participant.joined"],
});
// endpoint.secret is returned once: use it as DROIDHUB_WEBHOOK_SECRET.
await dh.org.webhooks.test(endpoint.id); // sends a signed webhook.test event
```

Leave `events` out to receive every type except `participant.joined` and
`participant.left`, which must be listed.

## Environment

| Variable | |
|---|---|
| `DROIDHUB_WEBHOOK_SECRET` | Required. The endpoint's signing secret (`whsec_…`). |
| `PORT` | Default: `3000`. |
| `WEBHOOK_URL` | `send-test.mjs` only. Default: `http://localhost:$PORT/webhooks/droidhub`. |

## Notes

- Answer with a 2xx quickly. DroidHub retries a delivery that times out (5 s)
  or gets a 429 or 5xx, up to three attempts in all.
- A retry or a redelivery carries the same `event.id`: use it to skip events
  you have already handled.
- `dh.org.webhooks.deliveries(endpointId)` lists every attempt for 30 days,
  and `dh.org.webhooks.redeliver(endpointId, deliveryId)` sends one again.
