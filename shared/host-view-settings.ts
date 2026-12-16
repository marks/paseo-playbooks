import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Client-side (device) preferences of the Playbooks screen, including which hosts it shows together. */
export const hostViewSettings = defineSettings({
  id: "host-view",
  scope: "device",
  version: 1,
  schema: z.object({
    /** Selected host server ids; absent means every configured host. */
    hosts: z.array(z.string()).optional(),
  }),
});
