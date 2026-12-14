import type { ActorInfo } from "../api/types";

export function actorText(item: { actorKind: string; actor?: ActorInfo }): string {
  return item.actor?.label ?? item.actorKind;
}
