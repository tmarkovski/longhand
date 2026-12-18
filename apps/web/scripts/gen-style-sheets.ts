/**
 * Short, legible samples for the four style buttons under the paper.
 * One transparent strip per model, in the same order as styleOptions().
 * Regenerate with pnpm --filter @longhand/web exec tsx scripts/gen-style-sheets.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";
import { offsetsToLine } from "@longhand/ink-core";
import { CalligrapherModel, EXPOSED_STYLES, parseCalligrapherWeights } from "@longhand/ink-calligrapher";
import { GravesModel, parseModelAssets } from "@longhand/ink-graves";
import { alignLine, lineToSvg, polishLine, RIBBON_WIDTH } from "@longhand/ink-render";
import type { EngineId } from "../src/protocol.js";

function weights(asset: string) {
  return new Uint8Array(readFileSync(new URL(`../../../packages/${asset}`, import.meta.url))).buffer;
}

function renderSheet(
  id: EngineId,
  model: CalligrapherModel | GravesModel,
  styles: readonly (number | null)[],
) {
  const ribbon = id === "calligrapher";
  const width = 300;
  const height = 120;
  const rows = styles.map((style, i) => {
    // A few primed hands leave a stray pen tap before the H at seed 42.
    const seed = !ribbon && [2, 7, 8, 9].includes(style ?? -1) ? 47 : 42;
    const line = offsetsToLine(model.write("Hello", { bias: 0.9, seed, style }));
    const sample = lineToSvg(ribbon ? alignLine(line) : polishLine(line), {
      renderer: ribbon ? "ribbon" : "pen",
      scale: 1.6,
      pen: { base: 2.2 },
      ribbonWidth: 2 * RIBBON_WIDTH,
      ink: "#1c1c28",
    });
    return sample.replace("<svg ", `<svg y="${i * height}" width="${width}" height="${height}" `);
  });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height * rows.length}">${rows.join("")}</svg>`;
  writeFileSync(new URL(`../public/styles/${id}.png`, import.meta.url), new Resvg(svg).render().asPng());
}

const calligrapher = new CalligrapherModel(
  parseCalligrapherWeights(weights("ink-calligrapher/assets/calligrapher-v1.bin")),
);
const graves = new GravesModel(parseModelAssets(weights("ink-graves/assets/graves-v2.bin")));
renderSheet("calligrapher", calligrapher, EXPOSED_STYLES);
renderSheet("graves", graves, [null, ...graves.styles]);
