"use server";

/**
 * The two colour pickers of the agent mark (DS-37, issue #639): a project's ground and an agent's
 * figure, written through core's `setProjectColour` / `setAgentColour` (`mark_colours`, #638),
 * never into an agent file or projects.yaml. `colour: null` is "Pick for me": the default rule of
 * a create (`pickProjectColour` / `pickAgentColour`), a colour no sibling uses while one is free.
 */
import {
  ColourRepository,
  markColours,
  pickAgentColour,
  pickProjectColour,
  setAgentColour,
  setProjectColour,
} from "@duskfleet/core";
import { revalidatePath } from "next/cache";
import { config, services } from "@/lib/data";

export interface ColourActionResult {
  ok: boolean;
  message: string;
}

/** Marks are drawn on nearly every page: refresh them all. */
function revalidate(): void {
  revalidatePath("/", "layout");
}

export async function setProjectColourAction(projectId: string, colour: string | null): Promise<ColourActionResult> {
  const cfg = config();
  const repo = new ColourRepository(services().db);
  try {
    let value = colour;
    if (value === null) {
      const used = [...markColours(repo, cfg).projects.values()].filter((p) => p.id !== projectId).map((p) => p.colour);
      value = pickProjectColour(used);
    }
    const mark = setProjectColour(repo, cfg, projectId, value);
    revalidate();
    return { ok: true, message: `${projectId} is ${mark.colour} now.` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

export async function setAgentColourAction(agentId: string, colour: string | null): Promise<ColourActionResult> {
  const cfg = config();
  const repo = new ColourRepository(services().db);
  try {
    let value = colour;
    if (value === null) {
      const marks = markColours(repo, cfg);
      const project = marks.agents.get(agentId)?.project ?? null;
      const used = [...marks.agents.values()]
        .filter((a) => a.id !== agentId && a.project === project)
        .map((a) => a.colour);
      value = pickAgentColour(used);
    }
    const mark = setAgentColour(repo, cfg, agentId, value);
    revalidate();
    return { ok: true, message: `${agentId} is ${mark.colour} now.` };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}
