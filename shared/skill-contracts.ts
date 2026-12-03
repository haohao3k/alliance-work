import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { DisabledBundled, SkillSelection, SkillSettings } from "./skill-settings.mjs";

export const skillsRead = defineRpc({
  name: "skills.read",
  input: z.object({ cwd: z.string() }),
  output: SkillSettings,
});

export const skillsSave = defineRpc({
  name: "skills.save",
  input: z.object({
    cwd: z.string(),
    selected: SkillSelection,
    revision: z.string(),
    disabledBundled: DisabledBundled.optional(),
  }),
  output: SkillSettings,
});
