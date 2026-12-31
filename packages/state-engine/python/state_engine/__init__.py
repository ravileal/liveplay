"""Public package surface of the isolated state engine.

The frozen export list is explicit: any new symbol must be reviewed and
documented in docs/state-engine/api.md (and listed in README.md).
"""

from .cancellation import (
    CancellationRegistry,
    CancellationToken,
    create_cancellation_registry,
)
from .definition import (
    Definition,
    StatechartError,
    create_definition,
    load_definition,
    state_path,
    validate_statechart,
)
from .epoch import bump_epoch, is_current_epoch
from .protocol import (
    ProtocolError,
    parse_cancel,
    parse_request,
    parse_response,
    serialize_cancel,
    serialize_request,
    serialize_response,
    validate_cancel,
    validate_request,
    validate_response,
)
from .reducer import create_reducer, initial_state
from .server_bridge import ServerBridge, create_server_bridge
from .single_flight import (
    SingleFlight,
    SingleFlightCancelled,
    SingleFlightClosed,
    Ticket,
    create_single_flight,
)
from .strategies import (
    Strategies,
    Strategy,
    StrategyNotFound,
    create_strategies,
    player_strategies,
    server_strategies,
)

__all__ = [
    "CancellationRegistry",
    "CancellationToken",
    "Definition",
    "ProtocolError",
    "ServerBridge",
    "SingleFlight",
    "SingleFlightCancelled",
    "SingleFlightClosed",
    "StatechartError",
    "Strategies",
    "Strategy",
    "StrategyNotFound",
    "Ticket",
    "bump_epoch",
    "create_cancellation_registry",
    "create_definition",
    "create_reducer",
    "create_server_bridge",
    "create_single_flight",
    "create_strategies",
    "initial_state",
    "is_current_epoch",
    "load_definition",
    "parse_cancel",
    "parse_request",
    "parse_response",
    "player_strategies",
    "serialize_cancel",
    "serialize_request",
    "serialize_response",
    "server_strategies",
    "state_path",
    "validate_cancel",
    "validate_request",
    "validate_response",
    "validate_statechart",
]
