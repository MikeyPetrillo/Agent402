// The container images CI pulls, and the one registry rule they meet.
//
// A GitHub-hosted runner pulls anonymously from a shared address. Docker Hub
// does not always answer such a pull: it rate-limits it, or answers "denied"
// with a bot-challenge page, and the job dies at "Initialize containers"
// before any test runs. So no workflow and no CI script pulls from Docker Hub:
// every image is read from Google's Docker Hub mirror, pinned by digest to the
// same image Docker Hub serves under that tag (the digest is the image's
// content address, so the mirror cannot serve other bytes).
//
//   - a service or job container image (`services.<n>.image`, `container:`,
//     `uses: docker://`) is `mirror.gcr.io/library/<name>:<tag>@sha256:<64 hex>`;
//   - a repo Dockerfile CI builds is read through `mirrorDockerfile`, which
//     moves each digest-pinned Docker Hub `FROM` to the same digest on the
//     mirror (scripts/ci/mirror-dockerfile.js), so production's Dockerfile and
//     its Dependabot updates stay as they are.
//
// scripts/test-ci-image-registries.js holds every workflow and CI script to it.
// No dependency: the workflow that builds the image runs this before any install.

export const MIRROR = "mirror.gcr.io/library/";

const NAME = "[a-z0-9]+(?:[._-][a-z0-9]+)*";
const DIGEST = "sha256:[0-9a-f]{64}";
/** An image CI may pull: the mirror, an official image, a tag for the reader and a digest that decides. */
export const ALLOWED_IMAGE = new RegExp(`^mirror\\.gcr\\.io/library/${NAME}(?::[\\w][\\w.-]{0,127})?@${DIGEST}$`);
/** A Docker Hub official image reference with a digest (what a repo Dockerfile names). */
const HUB_PINNED = new RegExp(`^(?:docker\\.io/)?(?:library/)?(${NAME}(?::[\\w][\\w.-]{0,127})?@${DIGEST})$`);

export function isAllowedImage(ref) {
  return ALLOWED_IMAGE.test(String(ref ?? "").trim());
}

/** The image's name without registry, tag or digest ("redis" for mirror.gcr.io/library/redis:7-alpine@sha256:...). */
export function imageName(ref) {
  const s = String(ref ?? "").trim().replace(/@sha256:[0-9a-f]+$/, "");
  const last = s.split("/").at(-1) || "";
  return last.replace(/:.*$/, "");
}

/**
 * A Dockerfile's text with every Docker Hub `FROM` moved to the mirror, the
 * digest unchanged. A stage name (`FROM deps`), `scratch` and an image already
 * on the mirror stay as they are; any other `FROM` (no digest, another
 * registry, a build argument) throws, so a build never falls back to Docker Hub.
 */
export function mirrorDockerfile(text) {
  const stages = new Set();
  return String(text).split("\n").map((line, i) => {
    const m = /^(\s*FROM\s+)((?:--\S+\s+)*)(\S+)(.*)$/i.exec(line);
    if (!m) return line;
    const [, head, flags, ref, rest] = m;
    const alias = /\bAS\s+(\S+)/i.exec(rest);
    let out;
    if (stages.has(ref.toLowerCase()) || ref === "scratch" || isAllowedImage(ref)) out = ref;
    else {
      const hub = HUB_PINNED.exec(ref);
      if (!hub) throw new Error(`line ${i + 1}: FROM ${ref} is not a digest-pinned Docker Hub official image or a mirror image: CI would pull it from Docker Hub`);
      out = MIRROR + hub[1];
    }
    if (alias) stages.add(alias[1].toLowerCase());
    return `${head}${flags}${out}${rest}`;
  }).join("\n");
}

/**
 * Every image a workflow (parsed YAML) pulls before or as a step:
 * [{ where, image }]. Service images, job containers and `docker://` actions.
 */
export function workflowImages(wf) {
  const out = [];
  for (const [jobName, job] of Object.entries(wf?.jobs || {})) {
    for (const [svc, def] of Object.entries(job?.services || {})) out.push({ where: `jobs.${jobName}.services.${svc}`, image: typeof def === "string" ? def : def?.image });
    if (job?.container) out.push({ where: `jobs.${jobName}.container`, image: typeof job.container === "string" ? job.container : job.container.image });
    if (typeof job?.uses === "string" && job.uses.startsWith("docker://")) out.push({ where: `jobs.${jobName}.uses`, image: job.uses.slice(9) });
    for (const [i, step] of (job?.steps || []).entries()) {
      if (typeof step?.uses === "string" && step.uses.startsWith("docker://")) out.push({ where: `jobs.${jobName}.steps[${i}]`, image: step.uses.slice(9) });
    }
  }
  return out;
}

// Flags of `docker run`/`create` that take a separate value (the image is the
// first word after the flags).
const VALUE_FLAGS = new Set(["-a", "-c", "-e", "-h", "-l", "-m", "-p", "-u", "-v", "-w", "--add-host", "--attach", "--cap-add", "--cap-drop", "--cidfile", "--cpus", "--device", "--dns", "--entrypoint", "--env", "--env-file", "--expose", "--gpus", "--health-cmd", "--hostname", "--ip", "--label", "--log-driver", "--log-opt", "--memory", "--mount", "--name", "--network", "--platform", "--publish", "--pull", "--restart", "--security-opt", "--shm-size", "--stop-signal", "--tmpfs", "--ulimit", "--user", "--volume", "--volumes-from", "--workdir"]);

/**
 * One shell line as words and operators: quotes and `$( )` stay inside their
 * word (quote marks removed), and `;`, `&`, `|` outside them end a command.
 * Enough to read a docker command line; not a shell.
 */
function tokens(line) {
  const out = [];
  let word = null, quote = null, depth = 0;
  const push = () => { if (word !== null) out.push({ word }); word = null; };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += ch;
      continue;
    }
    if (depth > 0) { word += ch; if (ch === "(") depth++; else if (ch === ")") depth--; continue; }
    if (ch === '"' || ch === "'") { word = word ?? ""; quote = ch; continue; }
    if (ch === "$" && line[i + 1] === "(") { word = (word ?? "") + "$("; depth = 1; i++; continue; }
    if (ch === "#" && word === null) break;
    if (/\s/.test(ch)) { push(); continue; }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") { push(); out.push({ op: ch }); continue; }
    word = (word ?? "") + ch;
  }
  push();
  return out;
}

/**
 * The docker commands a shell text runs: [{ verb, image?, stdinDockerfile?, file?, line }].
 * Continuation lines are joined first. `image` is the word a pull, run or
 * create names; a build records whether its Dockerfile comes from stdin or `-f`.
 */
export function dockerCommands(shell) {
  const joined = String(shell).replace(/\\\r?\n/g, " ");
  const out = [];
  for (const raw of joined.split(/\r?\n/)) {
    const toks = tokens(raw);
    // Split into simple commands at the operators; a command is its words.
    const cmds = [[]];
    for (const t of toks) { if (t.op) cmds.push([]); else cmds.at(-1).push(t.word); }
    for (const cmd of cmds) {
      // Leading VAR=value assignments and a sudo stay in front of the command.
      let k = 0;
      while (k < cmd.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd[k]) || cmd[k] === "sudo")) k++;
      if (cmd[k] !== "docker") continue;
      let verb = cmd[k + 1];
      let args = cmd.slice(k + 2);
      if (verb === "buildx" && args[0] === "build") { verb = "buildx build"; args = args.slice(1); }
      if (verb === "image" && args[0] === "pull") { verb = "pull"; args = args.slice(1); }
      if (verb === "container" && (args[0] === "run" || args[0] === "create")) { verb = args[0]; args = args.slice(1); }
      if (!["pull", "run", "create", "build", "buildx build"].includes(verb)) continue;
      args = args.filter((a) => !/^\d?[<>]/.test(a));
      if (verb === "pull") { out.push({ verb, image: args.find((a) => !a.startsWith("-")), line: raw.trim() }); continue; }
      if (verb === "run" || verb === "create") {
        let image;
        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (a.startsWith("-")) { if (!a.includes("=") && VALUE_FLAGS.has(a)) i++; continue; }
          image = a; break;
        }
        out.push({ verb, image, line: raw.trim() });
        continue;
      }
      let file = null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "-f" || args[i] === "--file") file = args[i + 1] ?? null;
        else if (/^(?:-f|--file=)./.test(args[i])) file = args[i].replace(/^(?:-f|--file=)/, "");
      }
      const positional = args.filter((a, i) => (a === "-" || !a.startsWith("-")) && !(i > 0 && /^(?:-f|--file|-t|--tag|--progress|--build-arg|--target|--platform|--secret|--build-context)$/.test(args[i - 1])));
      out.push({ verb: "build", file, stdinDockerfile: file === "-" || positional.at(-1) === "-", line: raw.trim() });
    }
  }
  return out;
}

/** A shell word that is a variable (the image a step built and named itself). */
export const isShellVariable = (w) => /^\$(?:\{?[A-Za-z_][A-Za-z0-9_]*\}?|\{\{)/.test(String(w ?? ""));
