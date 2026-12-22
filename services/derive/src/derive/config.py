"""`derive`'s settings: who may ask it, where it reads media, and how much a decode may hold.

None of them names a credential, because `derive` holds none (ADR 0043). It reads a cell by the link it is handed.
"""

from functools import lru_cache
from typing import Final, Self

from pydantic import Field, HttpUrl, model_validator

from workbench.config import Settings, StringList


MiB: Final = 1024 * 1024
#: What the serving process may hold beside its decodes. It held 98 MiB after its first request, and 19 MB more for each
#: answer of the largest spectrogram, so there is room for three of those at once (aarch64, December 2026).
SERVING_BYTES: Final = 160 * MiB


class DeriveSettings(Settings):
    """What `derive` reads from its environment."""

    #: The viewer's signed media door (``.../api/signed-media``). A link is appended to it, so no caller can name another
    #: address to read.
    media_url: HttpUrl = Field(alias="DERIVE_MEDIA_URL")
    #: The cluster's ServiceAccount issuer, as a token's ``iss`` names it. Unset only with sign-in off.
    caller_issuer: str | None = Field(default=None, alias="DERIVE_CALLER_ISSUER")
    #: Where the issuer's discovery document and keys are read, when not at the issuer itself.
    caller_keys_url: str | None = Field(default=None, alias="DERIVE_CALLER_KEYS_URL")
    #: Whether that address may be plain HTTP, as a mirror's inside the cluster is.
    caller_keys_allow_http: bool = Field(default=False, alias="DERIVE_CALLER_KEYS_ALLOW_HTTP")
    audience: str = Field(default="workbench-derive", min_length=1, alias="DERIVE_AUDIENCE")
    #: The subjects admitted, each ``system:serviceaccount:<namespace>:<account>``.
    callers: StringList = Field(default_factory=list, alias="DERIVE_CALLERS")
    #: Admits every caller. For a local stack, and refused beside an issuer.
    insecure_allow_unauthenticated: bool = Field(default=False, alias="WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED")
    #: How many decodes run at once. One more is refused with 503 and Retry-After.
    decodes: int = Field(default=2, ge=1, le=16, alias="DERIVE_DECODES")
    #: The address space one decode may map (``RLIMIT_AS``). A decode that needs more fails, and only its own request with it.
    #: An hour of 48 kHz stereo mapped 267 MiB at its peak, 224 MiB of that the interpreter and its libraries (2026-12-08).
    decode_memory_bytes: int = Field(default=512 * MiB, ge=192 * MiB, alias="DERIVE_DECODE_MEMORY_BYTES")
    #: The container's memory limit, which the chart passes on. Without it the decodes are not checked against any.
    memory_limit_bytes: int | None = Field(default=None, gt=0, alias="WORKBENCH_MEMORY_LIMIT_BYTES")

    @model_validator(mode="after")
    def _callers_are_verified_or_sign_in_is_off(self) -> Self:
        if self.caller_issuer is None:
            if not self.insecure_allow_unauthenticated:
                raise ValueError("DERIVE_CALLER_ISSUER names the issuer of the tokens derive admits: set it, or WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED=true")
            return self
        if self.insecure_allow_unauthenticated:
            raise ValueError("WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED is refused beside DERIVE_CALLER_ISSUER: callers are verified")
        if not self.callers:
            raise ValueError("DERIVE_CALLERS names the subjects admitted: with none, every caller would be refused")
        return self

    @model_validator(mode="after")
    def _the_decodes_fit_under_the_limit(self) -> Self:
        """Refuse decodes that together could pass the container's limit, where the kernel would kill the whole pod."""
        if self.memory_limit_bytes is None:
            return self
        needed = SERVING_BYTES + self.decodes * self.decode_memory_bytes
        if needed > self.memory_limit_bytes:
            raise ValueError(
                f"{self.decodes} decodes of {self.decode_memory_bytes // MiB} MiB and {SERVING_BYTES // MiB} MiB to serve need {needed // MiB} MiB, "
                f"past the container's {self.memory_limit_bytes // MiB} MiB: lower DERIVE_DECODES or DERIVE_DECODE_MEMORY_BYTES, or raise the limit"
            )
        return self


@lru_cache
def get_derive_settings() -> DeriveSettings:
    return DeriveSettings.model_validate({})
