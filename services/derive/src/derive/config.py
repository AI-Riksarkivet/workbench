"""`derive`'s settings: the app factory's (``WORKBENCH_*``), who may call it, where it reads media, and its decode bounds.

None names a credential, because `derive` holds none (ADR 0043): it verifies its callers' tokens against the key set
their issuer publishes, which is public material, and it reads a cell through the link it is handed, which is the
cell's only permission.
"""

from functools import lru_cache
from typing import Final, Self

from pydantic import Field, HttpUrl, model_validator

from workbench.config import Settings, StringList


MiB: Final = 1024 * 1024
#: What the serving process holds beside its decodes: the interpreter, the app factory and its telemetry, the verifier
#: and each running decode's answer. Measured 2026-12-08 on the workspace's venv (aarch64): 98 MiB resident after start
#: and one request. An answer is held as the decode's outcome, the model it validates to and the JSON it is sent as:
#: measured 2026-12-14 on the largest spectrogram (3.7 MB of JSON, `workbench.derived_media.ANSWER_JSON_BYTES`), 19 MB of
#: Python objects at the peak, so the two decodes `DERIVE_DECODES` allows by default fit with room beside the 98 MiB.
SERVING_BYTES: Final = 160 * MiB


class DeriveSettings(Settings):
    """Where `derive` reads, who may ask it, and how much one decode may hold."""

    #: The viewer's signed media door (``.../api/signed-media``): a link `derive` is handed is appended to it, so it
    #: fetches nothing a caller names but a token for this one door.
    media_url: HttpUrl = Field(alias="DERIVE_MEDIA_URL")
    #: The issuer of the tokens `derive` admits, as their ``iss`` names it: the cluster's ServiceAccount issuer. Unset
    #: only with sign-in off (`insecure_allow_unauthenticated`), a local stack.
    caller_issuer: str | None = Field(default=None, alias="DERIVE_CALLER_ISSUER")
    #: Where that issuer's discovery document and key set are read, when not at the issuer itself (the development
    #: cluster's issuer mirror): public material, read with no credential.
    caller_keys_url: str | None = Field(default=None, alias="DERIVE_CALLER_KEYS_URL")
    #: Whether that address may be plain HTTP: the development mirror, an in-cluster Service.
    caller_keys_allow_http: bool = Field(default=False, alias="DERIVE_CALLER_KEYS_ALLOW_HTTP")
    #: The audience a caller's token must name: `derive`'s own, which no other door accepts.
    audience: str = Field(default="workbench-derive", min_length=1, alias="DERIVE_AUDIENCE")
    #: The subjects admitted (``system:serviceaccount:<namespace>:<account>``): the viewer's pods.
    callers: StringList = Field(default_factory=list, alias="DERIVE_CALLERS")
    #: The only way to run with no caller verified, refused beside an issuer; a local stack on the loopback.
    insecure_allow_unauthenticated: bool = Field(default=False, alias="WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED")
    #: How many decodes run at once; one past it is refused with 503 and Retry-After.
    decodes: int = Field(default=2, ge=1, le=16, alias="DERIVE_DECODES")
    #: The address space one decode's process may map (``RLIMIT_AS``): a decode that needs more fails that request with
    #: the reason, and its process ends with it. 512 MiB is about twice what an hour of 48 kHz stereo needs
    #: (`derive.decodes.DECODE_ENVIRONMENT`: 267 MiB mapped at its peak, 224 MiB of it the interpreter, PyAV, numpy and
    #: httpx once loaded, measured 2026-12-08).
    decode_memory_bytes: int = Field(default=512 * MiB, ge=192 * MiB, alias="DERIVE_DECODE_MEMORY_BYTES")
    #: The container's memory limit (the chart's downward API); unset where nothing renders one.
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
        """Every decode at its whole address space, beside the serving process, within the container's limit: so a decode
        that needs more is refused by its own limit, inside its own request, and the kernel never kills the pod."""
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
