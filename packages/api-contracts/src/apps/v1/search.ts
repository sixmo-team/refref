import { z } from "zod";
import { type ConsoleContract, text } from "./common";
import { participant } from "./participants";

const participants = z.array(
  participant.pick({ id: true, kind: true, externalId: true, name: true, email: true }),
);
const program = z.object({ id: text, name: text });
export const searchContracts = {
  // Participant and Program matches. The webapp owns its catalog of settings pages.
  "search.global": {
    request: z.strictObject({ query: z.string().max(100) }),
    response: z.object({
      participants,
      programs: z.array(program),
    }),
  },
  "partner.search": {
    request: z.strictObject({ query: z.string().trim().min(1).max(100) }),
    response: z.object({
      participants,
      programs: z.array(program.extend({ source: z.enum(["core", "partner"]) })),
    }),
  },
} satisfies Record<string, ConsoleContract>;
