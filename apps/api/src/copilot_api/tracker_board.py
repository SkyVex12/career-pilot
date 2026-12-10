"""The read-only Applications board shared by HubRuby's application summary pages."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

Stage = Literal["applied", "interview", "offer", "rejected"]
BoardId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,128}$")]
DEFAULT_COMPLETE_BOARD_LIMIT = 250
MAX_COMPLETE_BOARD_LIMIT = 500


class TrackerPlacement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    board_id: BoardId
    list_id: BoardId


class BoardList(BaseModel):
    id: BoardId
    title: str = Field(min_length=1, max_length=255)
    color: str = Field(pattern=r"^[a-z][a-z0-9-]{0,31}$")
    position: int
    locked: bool
    on_enter_stage: Stage | None
    default_for_stages: list[Stage]


class TrackerBoard(BaseModel):
    id: BoardId
    version: int
    lists: list[BoardList]

    @classmethod
    def from_provider(cls, raw: object) -> "TrackerBoard | None":
        if raw is None:
            return None
        try:
            board = cls.model_validate(raw)
        except ValidationError:
            return None
        if not board.lists or len({entry.id for entry in board.lists}) != len(board.lists):
            return None
        board.lists.sort(key=lambda entry: entry.position)
        return board


def stored_placement(row: Any) -> dict[str, str] | None:
    if row["tracker_board_id"] is None:
        return None
    return {"board_id": row["tracker_board_id"], "list_id": row["tracker_list_id"]}
