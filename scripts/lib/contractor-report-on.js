// The federal contractor report is behind CONTRACTOR_REPORT (off by default,
// src/contractor-report-switch.js). A suite that drives the kit itself imports
// this before any src/ module, so the storefront table, the tier summary and
// the handler are the ones a server with the switch on has.
// scripts/test-contractor-report-switch.js covers the off state.
process.env.CONTRACTOR_REPORT = "on";
