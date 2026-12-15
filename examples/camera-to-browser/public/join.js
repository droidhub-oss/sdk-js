import { DroidHub } from "@droidhub/sdk";

/** Ask the server for a stream key, then join the room with it. */
export async function join(role) {
  const res = await fetch(`/key?as=${role}`, { method: "POST" });
  if (!res.ok) throw new Error(await res.text());
  const { baseUrl, roomId, key } = await res.json();
  return new DroidHub({ key, baseUrl }).room(roomId).connect();
}
