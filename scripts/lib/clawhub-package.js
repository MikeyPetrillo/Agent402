// The model provider plugin's name on ClawHub. ClawHub addresses a community
// package by its publisher scope: the bare name answers 404 even while the
// scoped listing is visible and clean (#2198), and OpenClaw never treats an
// unscoped bare name as a ClawHub lookup. npm keeps the bare name
// (openclaw/package.json). No imports: the publish job installs no packages.
export const CLAWHUB_PACKAGE = "@mikeypetrillo/agent402-model-provider";
/** The listing's public page. */
export const CLAWHUB_PAGE = "https://clawhub.ai/mikeypetrillo/plugins/agent402";
