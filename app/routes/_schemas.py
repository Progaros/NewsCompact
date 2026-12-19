"""Shared Pydantic request/config schemas across route modules."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

PodcastView = Literal["personal", "default"]
PodcastLang = Literal["auto", "de", "en"]
PodcastStyle = Literal["informative", "entertaining", "analytical", "briefing"]
PodcastFormat = Literal["solo", "dialogue"]
PodcastDaypart = Literal["none", "auto", "morning", "midday", "afternoon", "evening"]


class PodcastOptionsOptional(BaseModel):
    view: PodcastView | None = None
    max_stories: int | None = Field(None, ge=3, le=50)
    duration_minutes: int | None = Field(None, ge=1, le=180)
    language: PodcastLang | None = None
    style: PodcastStyle | None = None
    format: PodcastFormat | None = None
    daypart: PodcastDaypart | None = None
    fact_check: bool | None = None
    notify: bool | None = None
    script_only: bool | None = None


class PodcastOptionsRequired(BaseModel):
    duration_minutes: int = Field(15, ge=1, le=180)
    view: PodcastView = "personal"
    language: PodcastLang = "auto"
    style: PodcastStyle = "informative"
    format: PodcastFormat = "solo"
    daypart: PodcastDaypart = "none"
    max_stories: int | None = Field(None, ge=3, le=50)
    notify: bool = True
    script_only: bool = False
    fact_check: bool = True
