import { randomInt } from "node:crypto";
import { Filter } from "bad-words";
import { inputRefcodeSchema } from "@refref/api-contracts/v1";

const filter = new Filter();
const characters = "23456789abcdefghjkmnpqrstuvwxyz";

/** New partner codes only. Existing links and native codes keep their own contracts. */
export function requestedCode(value: unknown): string | null {
  const code = inputRefcodeSchema.safeParse(value);
  return code.success && !filter.isProfane(code.data) ? code.data : null;
}

function draw() {
  let value = "";
  for (let i = 0; i < 7; i++) value += characters.charAt(randomInt(characters.length));
  return value;
}

/** Share one budget between rejected text and concurrent uniqueness conflicts. */
export function* codeSuggestions(generate = draw, budget: 3 | 5 = 5): Generator<string, null> {
  for (let i = 0; i < budget; i++) {
    const code = requestedCode(generate());
    if (code) yield code;
  }
  return null;
}

export function suggestCode(options = codeSuggestions()): string | null {
  const next = options.next();
  return next.done ? null : next.value;
}
