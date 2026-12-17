// The operator credential budgets: wrong operator credentials per address,
// and the tighter per-address budget while the service-wide count of wrong
// credentials is at the guessing pager's line. Read by the gate that
// enforces them (src/server/operator-auth.js) and by the suites that state
// them, so no test types a figure the code does not run.
export const OPERATOR_ATTEMPT_PER_MIN = 10;
export const OPERATOR_ATTEMPT_PER_HOUR = 60;
export const OPERATOR_ATTEMPT_ELEVATED_PER_MIN = 2;
export const OPERATOR_ATTEMPT_ELEVATED_PER_HOUR = 5;
