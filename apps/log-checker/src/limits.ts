/** Every limit the checks use. Starting values, to be tuned with real logs. */
export const limits = {
  can: { warnPct: 70, seriousPct: 90, forSec: 0.5, errorCounter: 96 },
  vision: { rejectWarn: 0.5, rejectSerious: 0.8, minResults: 20, dropSeriousSec: 2, expectedReasons: ["Spinning Too Fast"] },
  battery: { warnV: 8, seriousV: 7, restingV: 12.3, restingWindowSec: 5, startupSec: 2, joinSec: 1, drawWithinSec: 0.1 },
  motors: { totalA: 180, totalForSec: 1, partnerRatio: 1.5, partnerMin: 3, partnerMinW: 20, hotWarnC: 70, hotSeriousC: 90, frozenSec: 2, frozenActive: { volts: 1, duty: 0.1, amps: 1 } },
  connection: { delayMs: 50, loss: 0.1, forSec: 1, lostLoss: 0.99, lostForSec: 0.5, lostAfterSec: 1 },
  loops: { slowMs: 25, slowShare: 0.05 },
  coverage: { missingSec: 2 },
  linkSec: 2,
};
export type Limits = typeof limits;
