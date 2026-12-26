"use client";

import { useEffect, useState } from "react";
import { copyText } from "../lib/copy";
import { LiveStatus } from "./live-status";
import { buttonClasses } from "./ui/button";

const COPIED_FOR_MS = 2000;

interface CopyButtonProps {
  value: string;
  /** What is copied, for the button's accessible name: "input hash". */
  what: string;
}

/** Copies a full value that is shown shortened. Without a working clipboard it
 * shows the full value instead, so that it can be selected by hand. */
export function CopyButton({ value, what }: CopyButtonProps) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);

  // Cleared again so that a second copy is announced too.
  useEffect(() => {
    if (result !== "copied") return;
    const timer = setTimeout(() => setResult(null), COPIED_FOR_MS);
    return () => clearTimeout(timer);
  }, [result]);

  return (
    <>
      <button
        type="button"
        aria-label={`Copy ${what}`}
        onClick={async () => setResult((await copyText(value)) ? "copied" : "failed")}
        className={buttonClasses("secondary", "px-2 py-0.5 font-sans text-xs")}
      >
        {result === "copied" ? "Copied" : "Copy"}
      </button>
      <LiveStatus
        message={result === "copied" ? "Copied" : result === "failed" ? `Could not copy the ${what}` : ""}
      />
      {result === "failed" && (
        <span className="basis-full break-all text-left font-mono text-xs text-text-secondary">
          <span className="font-sans">Could not copy. Select it here: </span>
          {value}
        </span>
      )}
    </>
  );
}
