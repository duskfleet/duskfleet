/**
 * Test stand-in for app/agents/colour-actions (a "use server" module that writes mark_colours);
 * test/register.mjs maps it. Rendering never calls these: they only have to exist.
 */
export type ColourActionResult = { ok: boolean; message: string };

const done = async (): Promise<ColourActionResult> => ({ ok: true, message: "" });

export const setProjectColourAction = (_id: string, _colour: string | null) => done();
export const setAgentColourAction = (_id: string, _colour: string | null) => done();
