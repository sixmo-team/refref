import { z } from "zod";
import { workspaceRoles } from "@refref/types";
import { consoleDateSchema, id, noInput, offset, text } from "./common";

const teamLimit = z.codec(z.string().regex(/^[1-9][0-9]{0,2}$/), z.int().min(1).max(100), {
  decode: Number, encode: String,
});
const teamOffset = offset.removeDefault();

/** Core's refusal of `workspace.leave` for the last owner of the Workspace. */
export const lastOwnerLeaveMessage =
  "The last owner cannot leave the Workspace. Make another member an owner first.";

/**
 * The signed-in member leaves the Workspace of the path, with the cleanup of
 * a removal. The last owner cannot leave (409 `CONFLICT`). Each session of
 * the user that had the Workspace active moves to `workspaceId`, the user's
 * own Workspace, or null when only the participant portal remains.
 */
export const workspaceContracts = {
  "workspace.team": {
    request: z.strictObject({ userId: id.optional(), limit: teamLimit.optional(), offset: teamOffset.optional() }),
    response: z.strictObject({
      currentUserId: id,
      currentUserRole: z.enum(workspaceRoles),
      counts: z.strictObject({ total: z.int().nonnegative(), owners: z.int().nonnegative(), admins: z.int().nonnegative() }),
      members: z.array(z.strictObject({
        memberId: id, userId: id, name: text, email: text, avatar: text.nullable(),
        role: z.enum(workspaceRoles), joinedAt: consoleDateSchema, isCurrentUser: z.boolean(),
      })),
    }),
  },
  "workspace.updateRole": {
    request: z.strictObject({ memberId: id, role: z.enum(workspaceRoles) }),
    response: z.object({ memberId: id }),
  },
  "workspace.removeMember": {
    request: z.strictObject({ memberId: id }),
    response: z.object({ memberId: id }),
  },
  "workspace.leave": {
    request: noInput,
    response: z.object({ workspaceId: text.nullable() }),
  },
};
