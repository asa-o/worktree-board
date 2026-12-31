import type { BoardRow } from "../../board/model.ts";
import type { Place } from "../protocol.ts";

export function placeOf({ id, snapshot }: BoardRow): Place {
  return { id, registration: snapshot.generation, head: snapshot.head };
}
