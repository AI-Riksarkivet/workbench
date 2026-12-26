"""An app that draws an atlas of a Lance table it opens itself, with no workbench service.

    bun --cwd=frontend install && bun --cwd=frontend/examples/atlas run build
    bash examples/atlas/serve.sh /tmp/atlas 8090   # writes a million points, then runs this over them

`lance_atlas` plans and reads; this app opens the table, decides who may ask (here, anyone on this machine) and speaks
HTTP, by the doors `@workbench/atlas`'s `httpAtlas` reads. Its page (`frontend/examples/atlas`) is that package alone: the map, and the
items and statistics of what is selected on it. It is a sketch to read and to try the two with, in no image and no release (`README.md`).
"""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Annotated

import lance
import uvicorn
from fastapi import APIRouter, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from lance_atlas import DETAIL_POINTS, SELECTED_ROWS, WHOLE_POINTS, Answer, Atlas, AtlasError, Channel, ChunkRef, Distribution, GoneError, Space


class Selected(BaseModel):
    """The selected points, of a large selection as many as are read of one, evenly spaced, and how many there are; and
    the whole's distribution as the page was given it, whose steps they are counted in."""

    rowids: Annotated[list[int], Field(max_length=SELECTED_ROWS)]
    of: int | None = None
    like: Distribution


#: What `bun run build` makes of the page.
PAGE = Path(__file__).parents[2] / "frontend" / "examples" / "atlas" / "dist"


def create_app(
    table: str, space: Space, *, numbers: tuple[str, ...] = (), pictures: str | None = None, whole: int = WHOLE_POINTS, detail: int = DETAIL_POINTS
) -> FastAPI:
    app = FastAPI(title="An atlas of a Lance table")
    doors = APIRouter(prefix="/atlas")
    # What Lance reads of the table's metadata is kept between requests; each opens the table as it is then.
    session = lance.Session()
    # The columns a page is told of. A door that takes a column's name answers of these alone, whatever else the table holds.
    shown = {*numbers, *(channel.column for channel in space.channels), *([space.cluster] if space.cluster else [])}

    def atlas() -> Atlas:
        return Atlas(lance.dataset(table, session=session), space)

    @app.exception_handler(AtlasError)
    def refused(_request: Request, exc: AtlasError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=404 if isinstance(exc, GoneError) else 400)

    @doors.get("/points")
    def manifest() -> Response:
        return _arrow(atlas().manifest(whole=whole, detail=detail), "no-cache")

    @doors.get("/points/{chunk}")
    def points(chunk: str, fragment: int, start: int, end: int) -> Response:
        return _arrow(atlas().chunk(ChunkRef(id=chunk, fragment=fragment, start=start, end=end)), "max-age=31536000, immutable")

    @doors.get("/sample")
    def sample(version: str) -> Response:
        return _arrow(atlas().at(version).sample(), "no-cache")

    def told_of(column: str) -> str:
        if column not in shown:
            raise HTTPException(400, f"this atlas shows no column {column!r}")
        return column

    @doors.get("/distribution/{column}")
    def spread(column: str, version: str) -> Distribution:
        return atlas().at(version).distribution(told_of(column))

    @doors.post("/distribution/{column}")
    def spread_of_selected(column: str, version: str, points: Selected) -> Distribution:
        return atlas().at(version).distribution(told_of(column), rowids=points.rowids, of=points.of, like=points.like)

    @doors.get("/space")
    def described() -> dict[str, object]:
        """What the page needs to know of the table before it reads a point: how a point is named, coloured and counted."""
        return {
            "name": Path(table).stem,
            "shape": {
                "identity": [space.document, *space.keys],
                "document": space.document,
                "clustered": space.cluster is not None,
                "channels": [channel.name for channel in space.channels],
            },
            "numbers": numbers,
            "pictures": pictures is not None,
        }

    @doors.get("/picture")
    def picture(document: str) -> Response:
        """A document's picture, from the table of them."""
        if pictures is None:
            raise HTTPException(404, "this table has no pictures")
        named = document.replace("'", "''")
        found = lance.dataset(pictures, session=session).to_table(columns=["picture"], filter=f"document = '{named}'", limit=1)
        if found.num_rows == 0:
            raise HTTPException(404, f"{document} has no picture")
        return Response(found["picture"][0].as_py(), media_type="image/png", headers={"Cache-Control": "private, max-age=3600"})

    app.include_router(doors)
    if PAGE.is_dir():
        app.mount("/", StaticFiles(directory=PAGE, html=True))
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
    parser.add_argument("--number", action="append", default=[], help="a column of numbers whose spread the page shows")
    parser.add_argument("--pictures", help="a .lance table of a picture (PNG) a document, in the columns document and picture")
    parser.add_argument("--whole", type=int, default=WHOLE_POINTS, help="the most points a page reads whole; past it a sample is drawn first")
    parser.add_argument("--detail", type=int, default=DETAIL_POINTS, help="the most points a page holds of the chunks in view, beside a sample")
    parser.add_argument("--port", type=int, default=8090)
    parser.add_argument("--host", default="127.0.0.1", help="the address to listen on: any but this machine's own lets anyone who reaches it read the table")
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
    uvicorn.run(
        create_app(given.table, space, numbers=tuple(given.number), pictures=given.pictures, whole=given.whole, detail=given.detail),
        host=given.host,
        port=given.port,
    )


if __name__ == "__main__":
    main()
