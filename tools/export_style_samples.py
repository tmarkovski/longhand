"""Export the 13 recorded style lines as JSON for the site's "how it works" page.

Each style in the MLX reference is a real recorded line (stroke offsets,
already cleaned and normalized) plus its transcription. The page draws them
point by point, runs teacher-forced passes over them, and replays them as
style primers, so it needs the raw rows that graves-v2.bin no longer carries
(the shipped asset keeps only the baked primed states).

    uv run --directory tools python export_style_samples.py
"""

from __future__ import annotations

import json
from importlib.resources import files
from pathlib import Path

import click
import numpy as np

NUM_STYLES = 13
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "apps/web/src/how/samples.json"


@click.command()
@click.option("--out", type=click.Path(path_type=Path), default=DEFAULT_OUT, show_default=True)
def main(out: Path) -> None:
    styles = files("graves_handwriting_mlx") / "data" / "styles"
    samples = []
    for style_id in range(NUM_STYLES):
        strokes = np.load(str(styles / f"style-{style_id}-strokes.npy")).astype(float)
        text = np.load(str(styles / f"style-{style_id}-chars.npy")).tobytes().decode("utf-8")
        rows = [[round(x, 4), round(y, 4), int(eos)] for x, y, eos in strokes]
        samples.append({"id": style_id, "text": text, "rows": rows})
    # One sample per line keeps diffs readable.
    out.write_text("[\n" + ",\n".join(json.dumps(s, separators=(",", ":")) for s in samples) + "\n]\n")
    click.echo(f"wrote {out} ({out.stat().st_size / 1e3:.0f} KB)")


if __name__ == "__main__":
    main()
