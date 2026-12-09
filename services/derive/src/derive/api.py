"""`derive`'s one door: ``POST /api/v1/peaks``, the waveform of the one cell a signed media link names.

One request, one cell, one decode: no batch, nothing kept. The caller is verified first (`derive.callers`), then the
cell is read through the viewer's media door on the link alone (`derive.remote`) and decoded in a process of its own
under its memory limit (`derive.decodes`).
"""

from __future__ import annotations

from fastapi import APIRouter, Request, Response

from derive.callers import Caller
from derive.decodes import CallerLeft, Decodes
from workbench.derived_media import PeaksAsked


#: Mounted at the root, at the path it names: the viewer asks this one path whatever prefix the process is started with.
router = APIRouter(prefix="/api/v1", tags=["derive"])


@router.post("/peaks")
async def peaks(asked: PeaksAsked, request: Request, caller: Caller) -> Response:
    """The cell's waveform as :class:`workbench.derived_media.Peaks` JSON; 401 without a token for `derive`'s audience,
    403 for a subject not admitted or a link the media door refuses (expired, altered, its reader no longer a reader),
    404 for a cell that holds nothing, 422 for bytes FFmpeg does not decode or a decode past its memory limit (each with
    its reason), 503 with Retry-After while every decode slot is taken."""
    del caller
    decodes: Decodes = request.app.state.decodes
    try:
        answer = await decodes.peaks(asked.link, request.is_disconnected)
    except CallerLeft:
        return Response(status_code=499)
    return Response(answer.model_dump_json(), media_type="application/json", headers={"Cache-Control": "no-store"})
