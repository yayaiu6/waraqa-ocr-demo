"""Benchmark the upstream Waraqa book pipeline on local page images."""

import argparse
from collections import defaultdict
from dataclasses import asdict
import json
from pathlib import Path
import platform
import time
from importlib.metadata import version

from PIL import Image
import psutil
from waraqa.book.analyze import Models, analyze_page
from waraqa.book.couplets import CoupletModel
from waraqa.book.layout_detector import LayoutDetector
from waraqa.book.tables import TableModel
from waraqa.book.text_lines import TextLineDetector
from waraqa.ocr import Waraqa


class TimedSession:
    def __init__(self, session, name, timings):
        self.session = session
        self.name = name
        self.timings = timings

    def __getattr__(self, name):
        return getattr(self.session, name)

    def run(self, *args, **kwargs):
        start = time.perf_counter()
        try:
            return self.session.run(*args, **kwargs)
        finally:
            self.timings[self.name] += (time.perf_counter() - start) * 1000


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for model in ("reader", "lines", "layout", "tables", "couplets"):
        parser.add_argument(f"--{model}", required=True, type=Path)
    parser.add_argument("--threads", type=int, default=1)
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--jsonl", type=Path, help="Write UTF-8 JSON Lines to this file instead of stdout.")
    parser.add_argument("images", nargs="+", type=Path)
    args = parser.parse_args()
    timings = defaultdict(float)
    start = time.perf_counter()
    models = Models(
        reader=Waraqa(args.reader, threads=args.threads),
        lines=TextLineDetector(args.lines, threads=args.threads),
        layout=LayoutDetector(args.layout, threads=args.threads),
        couplets=CoupletModel(args.couplets, threads=args.threads),
        tables=TableModel(args.tables, threads=args.threads),
    )
    output = args.jsonl.open("w", encoding="utf-8") if args.jsonl else None

    def emit(record):
        line = json.dumps(record, ensure_ascii=False)
        if output:
            output.write(line + "\n")
            output.flush()
        else:
            print(line)

    emit({"runtime": "native", "waraqa": version("waraqa"), "hardware": platform.platform(),
          "threads": args.threads, "model_init_ms": (time.perf_counter() - start) * 1000})
    for name in ("reader", "lines", "layout", "tables", "couplets"):
        model = getattr(models, name)
        model.session = TimedSession(model.session, name, timings)
    process = psutil.Process()
    for iteration in range(args.repeat):
        for path in args.images:
            timings.clear()
            start, cpu_start = time.perf_counter(), time.process_time()
            with Image.open(path) as image:
                page = analyze_page(models, path.stem, image).page
            elapsed = time.perf_counter() - start
            cpu = time.process_time() - cpu_start
            memory = process.memory_info()
            emit({
                "image": str(path), "iteration": iteration, "latency_ms": elapsed * 1000,
                "inference_ms": dict(timings), "cpu_ms": cpu * 1000,
                "one_core_cpu_percent": 100 * cpu / elapsed,
                "rss_bytes": memory.rss, "process_lifetime_peak_rss_bytes": getattr(memory, "peak_wset", None),
                "page": asdict(page),
            })
    if output:
        output.close()


if __name__ == "__main__":
    main()
