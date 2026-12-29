import type {
  ConnectionState,
  Failsafe,
  FailsafeOptions,
  Participant,
  RoomConnection,
} from "./connection.js";
import { DroidHubError } from "./errors.js";
import { DataLink } from "./link.js";
import { ConnectionCore, dataMessage, requireCapability } from "./transports/shared.js";
import type { Capability, ConnectionGrant, GrantMedia, PauseState } from "./types.js";

/**
 * Joining a room: a data link for messages, who's there and permissions, and
 * a media session for video and audio, when the grant has any. Neither knows
 * about the other, so what carries the media can change on its own.
 */

/** Video and audio in one room, over one kind of transport. */
export interface MediaSession {
  readonly video: RoomConnection["video"];
  readonly audio: RoomConnection["audio"];
  disconnect(): Promise<void>;
}

/** A grant that includes media. */
export type MediaGrant = ConnectionGrant & { transport: NonNullable<ConnectionGrant["transport"]> };

/** Joins a room's media, and tells the core about it. One per transport kind (LiveKit today). */
export type MediaAdapter = (grant: MediaGrant, core: ConnectionCore) => Promise<MediaSession>;

const adapters = new Map<string, MediaAdapter>();

/** Entry points (node, browser) register what they can carry media over. */
export function registerTransport(kind: string, adapter: MediaAdapter): void {
  adapters.set(kind, adapter);
}

function adapterFor(kind: string): MediaAdapter {
  const adapter = adapters.get(kind);
  if (adapter) return adapter;
  // In Node, media comes with @droidhub/sdk-node.
  const inNode = typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node === "string";
  throw kind === "livekit" && inNode
    ? new DroidHubError(
        "missing_dependency",
        "Video and audio from Node need @droidhub/sdk-node: npm install @droidhub/sdk-node, and import DroidHub from it. Data alone doesn't: connect with can: [\"data.publish\"]."
      )
    : new DroidHubError("unsupported_transport", `This version of @droidhub/sdk can't carry video and audio over "${kind}". Update it.`);
}

/** What a connection that joined for data alone has in place of media. */
function noMedia(core: ConnectionCore): MediaSession {
  const refuse = (capability: Capability): never => {
    requireCapability(core.can, capability);
    throw new DroidHubError("media_fixed", "This connection joined for data alone. Connect again to add video or audio.", 409);
  };
  return {
    video: { publish: async () => refuse("video.publish"), streams: () => [], on: () => () => {} },
    audio: {
      publish: async () => refuse("audio.publish"),
      streams: () => [],
      blocked: false,
      unblock: async () => {},
      on: () => () => {},
    },
    disconnect: async () => {},
  };
}

/** Join the room a grant is for. Both parts are up when it returns, or neither is. */
export async function joinRoom(grant: ConnectionGrant, media?: MediaAdapter): Promise<RoomConnection> {
  if (grant.data?.kind !== "websocket") {
    throw new DroidHubError(
      "unsupported_transport",
      grant.data
        ? `This version of @droidhub/sdk can't carry data over "${String(grant.data.kind)}". Update it.`
        : "This DroidHub server has no data service, which this version of @droidhub/sdk needs."
    );
  }
  const join: MediaAdapter = grant.transport ? (media ?? adapterFor(grant.transport.kind)) : async (_grant, core) => noMedia(core);

  const link: DataLink = new DataLink(grant.data, {
    joined: (room) => core.joined(room),
    message: (topic, from, bytes) => core.receive(dataMessage(topic, from, bytes)),
    participant: (change, participant) => core.participant(change, participant),
    can: (can) => core.setGranted(can),
    paused: (paused) => core.setPaused(paused),
    refused: (topic, error) => core.events.emit("refused", { topic, error }),
    state: (state) => core.linkState("data", state),
    ended: (reason) => core.end(reason),
  });
  const core = new ConnectionCore(grant, link);
  const session = join(grant as MediaGrant, core);
  const leave = async () => {
    await Promise.allSettled([
      link.close(),
      // One still joining is left as soon as it has joined.
      session.then((s) => s.disconnect()),
    ]);
  };
  core.onEnd = leave;
  let joined: MediaSession;
  try {
    [joined] = await Promise.all([session, link.open()]);
  } catch (err) {
    void leave();
    throw err;
  }
  if (core.state === "disconnected") {
    throw new DroidHubError("connect_failed", "The connection was closed while joining.");
  }
  // A turn later, so handlers added right after `await connect()` miss nothing.
  setTimeout(() => core.start(), 0);
  return new Connection(core, joined);
}

class Connection implements RoomConnection {
  readonly video: RoomConnection["video"];
  readonly audio: RoomConnection["audio"];
  readonly data: RoomConnection["data"];
  readonly rpc: RoomConnection["rpc"];

  constructor(
    private readonly core: ConnectionCore,
    media: MediaSession
  ) {
    this.video = media.video;
    this.audio = media.audio;
    this.data = {
      send: (topic, payload, options) => core.send(topic, payload, options),
      on: (topic, handler) => core.messages.on(topic, handler),
    };
    this.rpc = core.rpc;
  }

  get roomId(): string {
    return this.core.roomId;
  }
  get identity(): string {
    return this.core.identity;
  }
  get can(): readonly Capability[] {
    return this.core.can;
  }
  get state(): ConnectionState {
    return this.core.state;
  }
  get paused(): PauseState | null {
    return this.core.paused;
  }
  get media(): GrantMedia | null {
    return this.core.media;
  }

  participants(): Participant[] {
    return this.core.participants();
  }

  failsafe(options?: FailsafeOptions): Failsafe {
    return this.core.failsafe(options);
  }

  on(event: string, handler: (value: never) => void): () => void {
    return this.core.events.on(event, handler as (value: unknown) => void);
  }

  async disconnect(): Promise<void> {
    this.core.end("client");
    await this.core.released;
  }
}
