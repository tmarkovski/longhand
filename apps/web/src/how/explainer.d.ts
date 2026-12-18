/** Fill `root` with the explainer markup and start it; returns the cleanup. */
export function mountExplainer(
  root: HTMLElement,
  options: { markup: string; modelUrl: string; samplesUrl: string },
): () => void;
