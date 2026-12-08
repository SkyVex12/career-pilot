"""Public installer links for the desktop app."""

import httpx2
from fastapi import APIRouter, HTTPException
from fastapi.responses import RedirectResponse

from copilot_api.deps import SvcDep

router = APIRouter()


@router.get("/download/mac", response_class=RedirectResponse, status_code=307)
@router.head("/download/mac", include_in_schema=False)
async def download_mac(svc: SvcDep) -> RedirectResponse:
    """Download the Universal DMG for Intel and Apple Silicon Macs."""
    base = svc.settings.desktop_releases_url
    unavailable = HTTPException(
        503,
        "Mac downloads are temporarily unavailable. Try again shortly.",
        headers={"Retry-After": "60", "Cache-Control": "no-store"},
    )
    # Only the signed release publisher writes the first object. Previews have a separate alias.
    async with httpx2.AsyncClient(timeout=4, follow_redirects=False) as client:
        for channel, name in (
            ("release", "Copilot-universal.dmg"),
            ("preview", "previews/Copilot-universal.dmg"),
        ):
            url = f"{base}/{name}"
            try:
                response = await client.head(url)
            except httpx2.RequestError as exc:
                raise unavailable from exc
            if response.status_code == 404:
                continue
            if response.status_code != 200:
                raise unavailable
            return RedirectResponse(
                url,
                status_code=307,
                headers={
                    "Cache-Control": "public, max-age=60",
                    "X-CoRuby-Download-Channel": channel,
                },
            )
    raise HTTPException(
        404, "A Mac installer has not been published yet.", headers={"Cache-Control": "no-store"}
    )
