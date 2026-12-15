# Examples

Each folder is a small app with its own `package.json` and README. They use
the SDK from this repository, so build it once from the root first:

```sh
npm install
```

| Example | What it shows |
|---|---|
| [camera-to-browser](camera-to-browser) | A Node server mints stream keys. One page publishes the webcam, another watches. |
| [device-control](device-control) | A Node device publishes generated video and acts on data messages. A page watches it and sends key presses and button commands. |
| [webhooks](webhooks) | Verifying signed webhook deliveries in Express, with the raw body. |

Each example needs an API key from your organisation, except `webhooks`,
which needs an endpoint's signing secret. Set `DROIDHUB_URL` to use a platform
other than `https://platform.droidhub.cloud`.
