import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { Role } from "./contracts";
import { HarnessSnapshot, ResolvedTier, RoutingConfig, RoutingDiagnostic, RoutingTierId } from "./routing";

export const RoutingStateOutput = z.object({
  config: RoutingConfig,
  revision: z.string(),
  source: z.enum(["user", "default"]),
  harnesses: z.array(HarnessSnapshot),
  resolved: z.array(ResolvedTier),
  diagnostics: z.array(RoutingDiagnostic),
  saved: z.array(z.object({ roomId: z.string(), revision: z.number().int() })),
});

export const routingRead = defineRpc({
  name: "routing.read",
  input: z.object({ refresh: z.boolean().optional() }),
  output: RoutingStateOutput,
});

export const routingSave = defineRpc({
  name: "routing.save",
  input: z.object({ config: RoutingConfig, revision: z.string().optional() }),
  output: RoutingStateOutput,
});

export const routingReset = defineRpc({
  name: "routing.reset",
  input: z.object({ revision: z.string().optional() }),
  output: RoutingStateOutput,
});

export const routingResolve = defineRpc({
  name: "routing.resolve",
  input: z.object({
    tier: RoutingTierId,
    role: Role.optional(),
    refresh: z.boolean().optional(),
  }),
  output: ResolvedTier,
});
