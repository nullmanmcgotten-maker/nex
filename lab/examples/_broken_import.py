# DELIBERATELY BROKEN: needs a package that is not installed. The Lab must explain this clearly.
import not_a_real_package_xyz
from freqtrade.strategy import IStrategy


class Broken(IStrategy):
    timeframe = "1h"
