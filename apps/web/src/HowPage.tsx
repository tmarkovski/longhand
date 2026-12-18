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
 * DOM and canvas code in ./how; this component only places it between the
 * site's header and footer.
 */
export default function HowPage() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(
    () => mountExplainer(ref.current!, { markup, modelUrl: "/model/graves-v2.bin", samplesUrl }),
    [],
  );
  return (
    <>
      <div className="mx-auto w-full max-w-[1240px] px-4 pt-7 sm:px-6 sm:pt-10">
        <SiteHeader page="how" />
      </div>
      <main ref={ref} />
      <div className="mx-auto w-full max-w-[1240px] px-4 pb-7 sm:px-6">
        <SiteFooter />
      </div>
    </>
  );
}
