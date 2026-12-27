// The NODE_OPTIONS the project's image sets, read from the Dockerfile with
// its build arguments at their defaults (`ARG NAME=value` above the ENV line),
// so a suite measures the image as a plain `docker build .` makes it.
export function imageNodeOptions(dockerfile) {
  const raw = /^ENV NODE_OPTIONS="([^"]*)"/m.exec(String(dockerfile))?.[1];
  if (typeof raw !== "string") return undefined;
  const args = Object.fromEntries([...String(dockerfile).matchAll(/^ARG ([A-Z0-9_]+)=(\S+)$/gm)].map((m) => [m[1], m[2]]));
  return raw.replace(/\$\{([A-Z0-9_]+)\}/g, (whole, name) => (Object.hasOwn(args, name) ? args[name] : whole));
}
