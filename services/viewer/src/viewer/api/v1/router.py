"""Router aggregation for the viewer service (lance-ns ``api/v1/router.py``).

Wire paths stay ``/api/*`` (the shipped frontend contract); the v1 directory is
the structural convention, not the URL.
"""

from fastapi import APIRouter

from viewer.api.v1.endpoints.atlas import router as atlas_router
from viewer.api.v1.endpoints.browse import router as browse_router
from viewer.api.v1.endpoints.chunks import router as chunks_router
from viewer.api.v1.endpoints.datasets import router as datasets_router
from viewer.api.v1.endpoints.derived_views import router as derived_views_router
from viewer.api.v1.endpoints.diarization import router as diarization_router
from viewer.api.v1.endpoints.graph import router as graph_router
from viewer.api.v1.endpoints.media import router as media_router
from viewer.api.v1.endpoints.neighbours import router as neighbours_router
from viewer.api.v1.endpoints.pages import router as pages_router
from viewer.api.v1.endpoints.query import router as query_router
from viewer.api.v1.endpoints.signed_media import router as signed_media_router
from viewer.api.v1.endpoints.system import router as system_router
from viewer.api.v1.endpoints.topics import router as topics_router


router = APIRouter()
for r in (
    datasets_router,
    derived_views_router,
    query_router,
    media_router,
    signed_media_router,
    pages_router,
    chunks_router,
    system_router,
    browse_router,
    neighbours_router,
    atlas_router,
    diarization_router,
    topics_router,
    graph_router,
):
    router.include_router(r)
