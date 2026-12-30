import { join } from "node:path";
import { resident } from "../src/board/resident.ts";

await resident(join(import.meta.dirname, "../dist"));
