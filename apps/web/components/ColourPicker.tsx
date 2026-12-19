"use client";

import { useRouter } from "next/navigation";
import { type RefObject, useRef, useState, useTransition } from "react";
import { type ColourActionResult, setAgentColourAction, setProjectColourAction } from "@/app/agents/colour-actions";
import type { PickerOption } from "@/lib/marks";
import { AgentMark } from "./AgentMark";

export interface ColourPickerProps {
  kind: "project" | "agent";
  /** The project id or the agent id. */
  id: string;
  /** The agent's project ground (null = the night tile); unused for a project. */
  ground: string | null;
  options: PickerOption[];
  /** The other subjects with the same colour. */
  sharedWith: string[];
}

/**
 * The "Colour" button and its popover (DS-37): a project's ground from the Agents group header,
 * an agent's figure from the agent page. A modal `<dialog>`: focus stays inside, Escape closes it,
 * focus goes back to the button. A used colour is labelled and can still be picked.
 */
export function ColourPicker(props: ColourPickerProps) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [pending, start] = useTransition();
  const [result, setResult] = useState<ColourActionResult | null>(null);

  const close = () => {
    dialog.current?.close();
  };
  const pick = (colour: string | null) =>
    start(async () => {
      const r =
        props.kind === "project"
          ? await setProjectColourAction(props.id, colour)
          : await setAgentColourAction(props.id, colour);
      setResult(r);
      if (r.ok) {
        close();
        router.refresh();
      }
    });

  return (
    <ColourPickerView
      {...props}
      dialogRef={dialog}
      openerRef={opener}
      pending={pending}
      error={result && !result.ok ? result.message : null}
      on={{
        open: () => {
          setResult(null);
          dialog.current?.showModal();
        },
        close,
        // the dialog closed (Escape included): focus back on the button
        closed: () => opener.current?.focus(),
        pick,
      }}
    />
  );
}

/** The markup of ColourPicker, stateless (render-tested). */
export function ColourPickerView({
  kind,
  id,
  ground,
  options,
  sharedWith,
  dialogRef,
  openerRef,
  pending,
  error,
  on,
}: ColourPickerProps & {
  dialogRef?: RefObject<HTMLDialogElement | null>;
  openerRef?: RefObject<HTMLButtonElement | null>;
  pending: boolean;
  error: string | null;
  on: { open: () => void; close: () => void; closed: () => void; pick: (colour: string | null) => void };
}) {
  const title = kind === "project" ? `Project colour · ${id}` : `Colour of "${id}"`;
  const titleId = `colour-${kind}-${id}`;
  const current = options.find((o) => o.current)?.colour;
  return (
    <>
      <button
        type="button"
        className="colour-btn"
        ref={openerRef}
        onClick={on.open}
        aria-haspopup="dialog"
        aria-label={`Colour of ${id}`}
      >
        Colour
      </button>
      <dialog className="colour-pop" ref={dialogRef} aria-labelledby={titleId} onClose={on.closed}>
        <h3 id={titleId}>{title}</h3>
        {kind === "agent" && (
          <p className="cp-note">
            {ground ? `Project ground: ${ground}.` : "No project: the night tile."} The sail is the tile&apos;s colour.
            {sharedWith.length > 0 && ` ${current} is shared with ${sharedWith.join(", ")}.`}
          </p>
        )}
        <div className={`cp-grid ${kind === "agent" ? "figures" : "grounds"}`}>
          {options.map((o) => (
            <button
              key={o.colour}
              type="button"
              className="cp-option"
              aria-pressed={o.current}
              disabled={pending}
              onClick={() => on.pick(o.colour)}
              title={o.usedBy.length ? `${o.colour}, used by ${o.usedBy.join(", ")}` : o.colour}
            >
              {kind === "project" ? (
                <span className={`cp-chip ground-${o.colour}`} aria-hidden="true" />
              ) : (
                <AgentMark mark={{ state: ground ? "project" : "none", ground, figure: o.colour }} size={32} />
              )}
              <span className="cp-name">{o.colour}</span>
              {o.current ? (
                <span className="cp-used">current</span>
              ) : (
                o.usedBy.length > 0 && <span className="cp-used">used: {o.usedBy.join(", ")}</span>
              )}
            </button>
          ))}
        </div>
        <p className="cp-note">
          {kind === "project"
            ? "A colour used by another project can still be picked: both projects then share it."
            : "A used colour can still be picked; with every colour used, Pick for me takes the least-used."}
        </p>
        <div className="cp-foot">
          <button type="button" disabled={pending} onClick={() => on.pick(null)}>
            Pick for me
          </button>
          <button type="button" onClick={on.close}>
            Close
          </button>
          {error && (
            <span className="cp-error" role="alert">
              {error}
            </span>
          )}
        </div>
      </dialog>
    </>
  );
}
