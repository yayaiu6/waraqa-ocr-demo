"""Bind unmodified Waraqa algorithms to asynchronous browser ONNX sessions."""

import base64
import dataclasses
import io
import json
import sys
import types
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image


def install_waraqa(wheel):
    with zipfile.ZipFile(io.BytesIO(wheel)) as package:
        for name in package.namelist():
            if name.startswith("waraqa/") and name.endswith(".py"):
                path = Path("/upstream") / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(package.read(name))
    root = Path("/upstream/waraqa/book")
    # Avoid the native conversion CLI and its filesystem/PDF dependencies.
    (root / "__init__.py").write_text("")
    # Only adapt the call boundaries that cross into ONNX Runtime Web.
    changes = {
        "analyze.py": [
            ("def build_page(", "async def build_page("),
            ("def structure(", "async def structure("),
            ("def _assets(", "async def _assets("),
            ("layout = structure(", "layout = await structure("),
            ("assets, crops = _assets(", "assets, crops = await _assets("),
            ("_couplets(couplets.pairs(", "_couplets(await couplets.pairs("),
            ("cells = table_model.cells(", "cells = await table_model.cells("),
        ],
        "couplets.py": [
            ("def pairs(", "async def pairs("),
            ("self.session.run(None,", "(await self.session.run(None,"),
            ('"pairwise": g[None]})[0][0]', '"pairwise": g[None]}))[0][0]'),
        ],
        "tables.py": [
            ("def cells(", "async def cells("),
            ("outputs = self.session.run(", "outputs = await self.session.run("),
        ],
    }
    for filename, replacements in changes.items():
        path = root / filename
        source = path.read_text(encoding="utf-8")
        for old, new in replacements:
            if source.count(old) != 1:
                raise RuntimeError(f"Unexpected upstream source in {filename}: {old}")
            source = source.replace(old, new)
        path.write_text(source, encoding="utf-8")
    # The native session constructor is deliberately unavailable in this runtime.
    sys.modules["onnxruntime"] = types.ModuleType("onnxruntime")
    sys.path.insert(0, "/upstream")


class BrowserSession:
    def __init__(self, run, name):
        self.invoke = run
        self.name = name

    async def run(self, _outputs, feeds):
        names = list(feeds)
        shapes = [list(feeds[name].shape) for name in names]
        buffers = [np.ascontiguousarray(feeds[name], dtype=np.float32).reshape(-1) for name in names]
        result = await self.invoke(self.name, json.dumps([names, shapes]), *buffers)
        return [np.asarray(values, dtype=np.float32).reshape(shape) for shape, values in json.loads(result)]


def render_book(payload, page_assets):
    from waraqa.book.book_rules import fix_book
    from waraqa.book.export import blocks, heading_levels, markdown
    from waraqa.book.page import Page
    from waraqa.book.render import BookRenderer
    from waraqa.book.toc import table_of_contents

    pages = [Page.from_dict(page) for page in json.loads(payload)]
    assets_by_page = json.loads(page_assets)
    fix_book(pages)
    output = []
    renderer = BookRenderer()
    chunks = renderer.render(pages)
    toc = table_of_contents(renderer.headings, len(chunks))
    text = markdown(blocks(chunks), heading_levels(toc))
    for assets in assets_by_page:
        for name, data in assets.items():
            text = text.replace(f"(assets/{name})", f"({data})")
    return text


async def reconstruct(payload, pixels, invoke, table_character):
    from waraqa.bidi import logical_from_visual
    from waraqa.book.analyze import Detections, build_page
    from waraqa.book.couplets import CoupletModel
    from waraqa.book.export import blocks, heading_levels, markdown
    from waraqa.book.layout_detector import Region
    from waraqa.book.render import BookRenderer
    from waraqa.book.tables import TableModel
    from waraqa.book.toc import table_of_contents

    doc = json.loads(payload)
    pixel_values = pixels.to_py()
    gray = Image.frombytes("L", (doc["width"], doc["height"]), bytes(pixel_values))
    regions = [Region(r["label"], tuple(r["box"]), r["score"]) for r in doc["regions"]]
    visuals = doc["visuals"]
    texts = [text.strip() for text in doc.get("texts", [logical_from_visual(text) for text in visuals])]
    couplets = CoupletModel.__new__(CoupletModel)
    couplets.session = BrowserSession(invoke, "couplets")
    couplets.model_path = doc["coupletsModel"]
    table_geometry = []

    class InspectableTable(TableModel):
        async def cells(self, gray, box):
            cells = await super().cells(gray, box)
            table_geometry.append({"box": box, "cells": [dataclasses.asdict(cell) for cell in cells]})
            return cells

    tables = InspectableTable.__new__(InspectableTable)
    tables.session = BrowserSession(invoke, "tables")
    chars = table_character.splitlines()
    if "<td></td>" not in chars:
        chars.append("<td></td>")
    if "<td>" in chars:
        chars.remove("<td>")
    tables.tokens = ["sos", *chars, "eos"]
    tables.input = "x"
    result = await build_page(doc["name"], gray, Detections(doc["boxes"], texts, visuals, set(), regions),
                              couplets, tables=tables)
    renderer = BookRenderer()
    chunks = renderer.render([result.page])
    toc = table_of_contents(renderer.headings, len(chunks))
    assets = {}
    for name, image in result.crops.items():
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        assets[name] = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
    asset_crops = {}
    for name, image in result.crops.items():
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        asset_crops[name] = base64.b64encode(buffer.getvalue()).decode("ascii")
    return json.dumps({"page": result.page.to_dict(),
                       "markdown": markdown(blocks(chunks), heading_levels(toc)),
                       "assets": assets, "tableGeometry": table_geometry,
                       "assetCrops": asset_crops,
                       }, ensure_ascii=False)


def page_asset_bytes(payload, pixel_values):
    from waraqa.book.page import Page
    import numpy as np

    page = Page.from_dict(json.loads(payload))
    assets = {}
    if pixel_values is None:
        return json.dumps(assets)
    pixels = np.asarray(pixel_values, dtype=np.uint8).reshape((page.height, page.width))
    for asset in page.assets:
        name = asset.file
        if not name or asset.label not in ("picture", "formula", "ornament"):
            continue
        x0, y0, x1, y1 = map(int, asset.box)
        image = Image.frombytes("L", (page.width, page.height), pixels.tobytes())
        image = image.crop((max(0, x0 - 4), max(0, y0 - 4), min(page.width, x1 + 4), min(page.height, y1 + 4)))
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        assets[name] = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
    return json.dumps(assets)
