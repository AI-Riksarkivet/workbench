"""`derive`'s two doors: the waveform of one stored cell, and its spectrogram.

A request names its cell by a signed media link. Each request decodes its cell anew, and nothing is kept.
"""

from __future__ import annotations

from fastapi import APIRouter, Request, Response

from derive.callers import Caller
from derive.decodes import CallerLeft, Decodes
from workbench.derived_media import PeaksAsked, SpectrogramAsked


#: Mounted at the root under its own prefix, so that no ``WORKBENCH_API_PREFIX`` moves the doors.
router = APIRouter(prefix="/api/v1", tags=["derive"])


@router.post("/peaks")
async def peaks(asked: PeaksAsked, request: Request, caller: Caller) -> Response:
    """Answer the cell's waveform, as :class:`workbench.derived_media.Peaks`.

    Refused with 401 without a token for `derive`'s audience, with 403 for a caller or a link that is not admitted, with 404
    for a cell that holds nothing, with 422 for media that does not decode within the memory limit, and with 503 while every
    decode slot is taken or the media door cannot be read.
    """
    del caller
    decodes: Decodes = request.app.state.decodes
    try:
        answer = await decodes.peaks(asked.link, request.is_disconnected)
    except CallerLeft:
        return Response(status_code=499)
    return Response(answer.model_dump_json(), media_type="application/json", headers={"Cache-Control": "no-store"})


@router.post("/spectrogram")
async def spectrogram(asked: SpectrogramAsked, request: Request, caller: Caller) -> Response:
    """Answer the cell's spectrogram, as :class:`workbench.derived_media.Spectrogram`: its coarse levels.

    With ``level`` and ``tile`` the answer is that one :class:`workbench.derived_media.SpectrogramTile`. It is refused as
    :func:`peaks` is.
    """
    del caller
    decodes: Decodes = request.app.state.decodes
    try:
        if asked.level is not None and asked.tile is not None:
            answer = (await decodes.tile(asked.link, asked.level, asked.tile, request.is_disconnected)).model_dump_json()
        else:
            answer = (await decodes.spectrogram(asked.link, request.is_disconnected)).model_dump_json()
    except CallerLeft:
        return Response(status_code=499)
    return Response(answer, media_type="application/json", headers={"Cache-Control": "no-store"})
