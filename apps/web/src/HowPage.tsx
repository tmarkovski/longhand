import { useEffect, useRef } from "react";
import { SiteFooter, SiteHeader } from "./controls.js";
import markup from "./how/explainer.html?raw";
import { mountExplainer } from "./how/explainer.js";
import samplesUrl from "./how/samples.json?url";
import "./how/explainer.css";

/**
 * "How it works": an animated walk through the Graves engine, from a
 * recorded pen movement to the rows the network reads, through its layers,
 * and back out as ink. The figures run the real model on the main thread
 * (instrumented, unlike the studio's worker), so the page is lazy-loaded
 * and only spins up when someone opens it. The explainer itself is plain
 * DOM and canvas code in ./how; this component gives it the same shell,
 * title and footer as the site's other pages.
 */

const sourceLink = "underline underline-offset-2 hover:text-foreground";

export default function HowPage() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(
    () => mountExplainer(ref.current!, { markup, modelUrl: "/model/graves-v2.bin", samplesUrl }),
    [],
  );
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 py-7 sm:px-6 sm:py-10">
      <header className="flex flex-col gap-5">
        <SiteHeader page="how" />
        <div>
          <h1 className="font-heading text-2xl font-semibold tracking-tight">How Longhand writes</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            type some text and a small neural network writes it by hand, one short pen movement at
            a time. this page walks through how that works, from the recordings it learned from to
            the ink you see in the studio.
          </p>
        </div>
      </header>

      <div ref={ref} className="how" />

      <SiteFooter
        lead={
          <>
            sources:{" "}
            <a className={sourceLink} href="https://arxiv.org/abs/1308.0850" target="_blank" rel="noreferrer">
              Graves’ 2013 paper
            </a>
            , sections 4 and 5; data preparation and weights from{" "}
            <a
              className={sourceLink}
              href="https://github.com/sjvasquez/handwriting-synthesis"
              target="_blank"
              rel="noreferrer"
            >
              sjvasquez/handwriting-synthesis
            </a>
            ; reference port{" "}
            <a
              className={sourceLink}
              href="https://github.com/tmarkovski/graves-handwriting-mlx"
              target="_blank"
              rel="noreferrer"
            >
              graves-handwriting-mlx
            </a>
          </>
        }
      />
    </main>
  );
}
