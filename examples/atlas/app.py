"""An app that draws an atlas of a Lance table it opens itself, with no workbench service.

    uv run python -m examples.atlas.app films.lance --x umap_x --y umap_y --document film_id --channel genre

`lance_atlas` plans and reads; this app opens the table, decides who may ask (here, anyone on this machine) and speaks
HTTP. It is a sketch to read and to try the library with, in no image and no release.
"""

from __future__ import annotations

import argparse

import lance
import uvicorn
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from lance_atlas import Answer, Atlas, AtlasError, Channel, ChunkRef, Distribution, GoneError, Space


class Selected(BaseModel):
    """The selected points, and the whole's distribution as the page was given it, whose steps they are counted in."""

    rowids: list[int]
    like: Distribution


def create_app(table: str, space: Space) -> FastAPI:
    app = FastAPI(title="An atlas of a Lance table")
    # What Lance reads of the table's metadata is kept between requests; each opens the table as it is then.
    session = lance.Session()

    def atlas() -> Atlas:
        return Atlas(lance.dataset(table, session=session), space)

    @app.exception_handler(AtlasError)
    def refused(_request: Request, exc: AtlasError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=404 if isinstance(exc, GoneError) else 400)

    @app.get("/points")
    def manifest() -> Response:
        return _arrow(atlas().manifest(), "no-cache")

    @app.get("/points/{chunk}")
    def points(chunk: str, fragment: int, start: int, end: int) -> Response:
        return _arrow(atlas().chunk(ChunkRef(id=chunk, fragment=fragment, start=start, end=end)), "max-age=31536000, immutable")

    @app.get("/sample")
    def sample(version: str) -> Response:
        return _arrow(atlas().at(version).sample(), "no-cache")

    @app.get("/distribution/{column}")
    def whole(column: str, version: str) -> Distribution:
        return atlas().at(version).distribution(column)

    @app.post("/distribution/{column}")
    def selected(column: str, version: str, points: Selected) -> Distribution:
        return atlas().at(version).distribution(column, rowids=points.rowids, like=points.like)

    return app


def _arrow(answer: Answer, kept: str) -> Response:
    return Response(answer.body, media_type="application/vnd.apache.arrow.stream", headers={"Cache-Control": f"private, {kept}"})


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve an atlas of a Lance table on this machine.")
    parser.add_argument("table", help="the .lance table's path or URI")
    parser.add_argument("--x", required=True)
    parser.add_argument("--y", required=True)
    parser.add_argument("--document", required=True, help="the column naming what a point belongs to")
    parser.add_argument("--key", action="append", default=[], help="a further column that names a point")
    parser.add_argument("--label", help="the column a document is called by")
    parser.add_argument("--cluster")
    parser.add_argument("--channel", action="append", default=[], help="a column to colour by")
    parser.add_argument("--port", type=int, default=8090)
    given = parser.parse_args()
    space = Space(
        x=given.x,
        y=given.y,
        document=given.document,
        keys=tuple(given.key),
        label=given.label,
        cluster=given.cluster,
        channels=tuple(Channel(name=column, column=column) for column in given.channel),
    )
    uvicorn.run(create_app(given.table, space), host="127.0.0.1", port=given.port)


if __name__ == "__main__":
    main()
