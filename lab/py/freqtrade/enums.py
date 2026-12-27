import enum

class RunMode(enum.Enum):
    BACKTEST = "backtest"
    LIVE = "live"
    DRY_RUN = "dry_run"
    HYPEROPT = "hyperopt"
    OTHER = "other"

class CandleType(enum.Enum):
    SPOT = "spot"
    FUTURES = "futures"
    MARK = "mark"

class SignalType(enum.Enum):
    ENTER_LONG = "enter_long"
    EXIT_LONG = "exit_long"
    ENTER_SHORT = "enter_short"
    EXIT_SHORT = "exit_short"

class SignalDirection(enum.Enum):
    LONG = "long"
    SHORT = "short"
