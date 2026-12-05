import { z } from "zod";

/**
 * A user-chosen name for one provisioned login (`5x` and `20x` are the original two). It becomes part of an
 * OS credential-store key and of a file name, so it is restricted to [a-z0-9-] and never names a selection.
 */
export const ClaudeAccountId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,23}$/)
  .refine((id) => !["legacy", "inherit", "auto", "default"].includes(id), "Reserved account name");
export const ClaudeRole = z.enum(["director", "hq", "supervisor", "lead", "peer", "lens"]);
export const ClaudeSelection = z.union([z.literal("legacy"), ClaudeAccountId]);
export const ClaudeRoomId = z.uuid();
export const ClaudeProjectAccounts = z
  .object({ version: z.literal(1), projects: z.record(ClaudeRoomId, ClaudeAccountId).default({}) })
  .strict();
export const ClaudeAccounts = z
  .object({
    version: z.literal(1),
    accounts: z.array(ClaudeAccountId),
    defaultAccount: ClaudeSelection,
    roles: z.partialRecord(ClaudeRole, ClaudeSelection).default({}),
    projects: ClaudeProjectAccounts.shape.projects,
  })
  .strict();
