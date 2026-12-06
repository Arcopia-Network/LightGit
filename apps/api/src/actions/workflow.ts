/**
 * Workflow definitions: GitHub Actions compatible YAML.
 *
 * Supported:
 *   name, on (push/pull_request with branches/branches-ignore/tags/paths/
 *   paths-ignore, release types, issues types, schedule cron,
 *   workflow_dispatch inputs), env, defaults.run.shell / working-directory,
 *   jobs.<id>: name, runs-on, needs, if, env, timeout-minutes,
 *   continue-on-error, container (image / env), strategy.matrix (include /
 *   exclude, fail-fast, max-parallel), outputs, steps: name, run, shell,
 *   env, if, working-directory, continue-on-error, timeout-minutes, id.
 *   `uses:` supports actions/checkout and actions/upload-artifact (handled natively by the runner);
 *   other `uses:` references are rejected at parse time with a clear error.
 *
 * Expressions: `${{ ... }}` with contexts github, env, secrets, vars, matrix,
 * needs, inputs, steps, job, runner; operators ==, !=, &&, ||, !, <, >, <=, >=;
 * functions contains, startsWith, endsWith, format, join, toJSON, fromJSON,
 * success, failure, always, cancelled, hashFiles (runner side).
 */
import { parse as parseYaml } from 'yaml';
import { globMatch } from '@lightgit/shared';

export interface StepDef {
  id?: string;
  name: string;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
  shell?: string;
  env: Record<string, string>;
  if?: string;
  workingDirectory?: string;
  continueOnError: boolean;
  timeoutMinutes?: number;
}

export interface JobDef {
  key: string;
  name: string;
  runsOn: string[];
  needs: string[];
  if?: string;
  env: Record<string, string>;
  timeoutMinutes: number;
  continueOnError: boolean;
  container?: { image: string; env: Record<string, string> };
  strategy?: { matrix: MatrixDef; failFast: boolean; maxParallel?: number };
  outputs: Record<string, string>;
  steps: StepDef[];
  defaults: { shell?: string; workingDirectory?: string };
}

export interface MatrixDef {
  dims: Record<string, unknown[]>;
  include: Array<Record<string, unknown>>;
  exclude: Array<Record<string, unknown>>;
}

export interface TriggerFilter {
  branches?: string[];
  branchesIgnore?: string[];
  tags?: string[];
  tagsIgnore?: string[];
  paths?: string[];
  pathsIgnore?: string[];
  types?: string[];
}

export interface DispatchInput {
  description?: string;
  required?: boolean;
  default?: string | undefined;
  type?: string;
  options?: string[] | undefined;
}

export interface WorkflowDef {
  name: string;
  path: string;
  on: {
    push?: TriggerFilter;
    pull_request?: TriggerFilter;
    release?: TriggerFilter;
    issues?: TriggerFilter;
    schedule?: string[];
    workflow_dispatch?: { inputs: Record<string, DispatchInput> };
  };
  env: Record<string, string>;
  jobs: JobDef[];
}

export class WorkflowError extends Error {}

const str = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v));
const list = (v: unknown): string[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map(str) : [str(v)]);
const strMap = (v: unknown): Record<string, string> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, str(x)]));
};

function filterOf(v: unknown): TriggerFilter {
  if (!v || typeof v !== 'object') return {};
  const o = v as Record<string, unknown>;
  const f: TriggerFilter = {};
  if (o.branches !== undefined) f.branches = list(o.branches);
  if (o['branches-ignore'] !== undefined) f.branchesIgnore = list(o['branches-ignore']);
  if (o.tags !== undefined) f.tags = list(o.tags);
  if (o['tags-ignore'] !== undefined) f.tagsIgnore = list(o['tags-ignore']);
  if (o.paths !== undefined) f.paths = list(o.paths);
  if (o['paths-ignore'] !== undefined) f.pathsIgnore = list(o['paths-ignore']);
  if (o.types !== undefined) f.types = list(o.types);
  return f;
}

const SUPPORTED_USES = /^actions\/(checkout|upload-artifact)@/;

export function parseWorkflow(path: string, text: string): WorkflowDef {
  let doc: unknown;
  try {
    doc = parseYaml(text, { strict: true, uniqueKeys: true, maxAliasCount: 100 });
  } catch (err) {
    throw new WorkflowError(`${path}: invalid YAML: ${(err as Error).message}`);
  }
  if (!doc || typeof doc !== 'object') throw new WorkflowError(`${path}: workflow must be a mapping`);
  const d = doc as Record<string, unknown>;
  // YAML 1.1 parsers turn the key "on" into true; support both
  const onRaw = d.on ?? (d as Record<string, unknown>)['true'];
  const on: WorkflowDef['on'] = {};
  const events: Array<[string, unknown]> =
    typeof onRaw === 'string' ? [[onRaw, null]] : Array.isArray(onRaw) ? onRaw.map((e) => [str(e), null]) : onRaw && typeof onRaw === 'object' ? Object.entries(onRaw) : [];
  if (events.length === 0) throw new WorkflowError(`${path}: "on" must declare at least one trigger`);
  for (const [name, cfg] of events) {
    switch (name) {
      case 'push':
      case 'pull_request':
      case 'release':
      case 'issues':
        on[name] = filterOf(cfg);
        break;
      case 'schedule':
        on.schedule = (Array.isArray(cfg) ? cfg : []).map((s) => str((s as Record<string, unknown>)?.cron)).filter((c) => /^(\S+\s+){4}\S+$/.test(c));
        if (!on.schedule.length) throw new WorkflowError(`${path}: schedule needs at least one valid 5-field cron entry`);
        break;
      case 'workflow_dispatch': {
        const inputs = (cfg as Record<string, unknown> | null)?.inputs;
        on.workflow_dispatch = { inputs: {} };
        if (inputs && typeof inputs === 'object') {
          for (const [k, v] of Object.entries(inputs as Record<string, Record<string, unknown>>)) {
            on.workflow_dispatch.inputs[k] = {
              description: str(v?.description),
              required: Boolean(v?.required),
              default: v?.default === undefined ? undefined : str(v.default),
              type: str(v?.type) || 'string',
              options: v?.options ? list(v.options) : undefined,
            } as DispatchInput;
          }
        }
        break;
      }
      default:
        throw new WorkflowError(`${path}: unsupported trigger "${name}"`);
    }
  }

  const jobsRaw = d.jobs;
  if (!jobsRaw || typeof jobsRaw !== 'object' || Array.isArray(jobsRaw)) throw new WorkflowError(`${path}: "jobs" must be a mapping`);
  const defaultsRun = ((d.defaults as Record<string, unknown> | undefined)?.run ?? {}) as Record<string, unknown>;
  const jobs: JobDef[] = [];
  for (const [key, jr] of Object.entries(jobsRaw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new WorkflowError(`${path}: invalid job id "${key}"`);
    const j = (jr ?? {}) as Record<string, unknown>;
    const stepsRaw = j.steps;
    if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) throw new WorkflowError(`${path}: job "${key}" needs at least one step`);
    const jobDefaults = ((j.defaults as Record<string, unknown> | undefined)?.run ?? {}) as Record<string, unknown>;
    const steps: StepDef[] = stepsRaw.map((sr, i) => {
      const s = (sr ?? {}) as Record<string, unknown>;
      const run = s.run === undefined ? undefined : str(s.run);
      const uses = s.uses === undefined ? undefined : str(s.uses);
      if (!run && !uses) throw new WorkflowError(`${path}: job "${key}" step ${i + 1} needs "run" or "uses"`);
      if (uses && !SUPPORTED_USES.test(uses)) {
        throw new WorkflowError(`${path}: job "${key}" step ${i + 1}: action "${uses}" is not supported (supported: actions/checkout, actions/upload-artifact); use a "run" step instead`);
      }
      const step: StepDef = {
        name: str(s.name) || (uses ? `Run ${uses}` : `Run ${(run ?? '').split('\n')[0]?.slice(0, 60)}`),
        env: strMap(s.env),
        continueOnError: Boolean(s['continue-on-error']),
      };
      if (s.id !== undefined) step.id = str(s.id);
      if (run !== undefined) step.run = run;
      if (uses !== undefined) step.uses = uses;
      if (s.with !== undefined) step.with = strMap(s.with);
      if (s.shell !== undefined) step.shell = str(s.shell);
      if (s.if !== undefined) step.if = str(s.if);
      if (s['working-directory'] !== undefined) step.workingDirectory = str(s['working-directory']);
      if (s['timeout-minutes'] !== undefined) step.timeoutMinutes = Number(s['timeout-minutes']);
      return step;
    });
    let strategy: JobDef['strategy'];
    const st = j.strategy as Record<string, unknown> | undefined;
    if (st?.matrix) {
      const m = st.matrix as Record<string, unknown>;
      const dims: Record<string, unknown[]> = {};
      for (const [k, v] of Object.entries(m)) if (k !== 'include' && k !== 'exclude') dims[k] = Array.isArray(v) ? v : [v];
      strategy = {
        matrix: { dims, include: (Array.isArray(m.include) ? m.include : []) as Array<Record<string, unknown>>, exclude: (Array.isArray(m.exclude) ? m.exclude : []) as Array<Record<string, unknown>> },
        failFast: st['fail-fast'] === undefined ? true : Boolean(st['fail-fast']),
        ...(st['max-parallel'] !== undefined ? { maxParallel: Number(st['max-parallel']) } : {}),
      };
    }
    const container = j.container === undefined ? undefined : typeof j.container === 'string' ? { image: j.container, env: {} } : { image: str((j.container as Record<string, unknown>).image), env: strMap((j.container as Record<string, unknown>).env) };
    if (container && !container.image) throw new WorkflowError(`${path}: job "${key}" container needs an image`);
    const job: JobDef = {
      key,
      name: str(j.name) || key,
      runsOn: list(j['runs-on']).length ? list(j['runs-on']) : ['self-hosted'],
      needs: list(j.needs),
      env: strMap(j.env),
      timeoutMinutes: j['timeout-minutes'] !== undefined ? Number(j['timeout-minutes']) : 360,
      continueOnError: Boolean(j['continue-on-error']),
      outputs: strMap(j.outputs),
      steps,
      defaults: {
        ...(jobDefaults.shell ?? defaultsRun.shell ? { shell: str(jobDefaults.shell ?? defaultsRun.shell) } : {}),
        ...(jobDefaults['working-directory'] ?? defaultsRun['working-directory'] ? { workingDirectory: str(jobDefaults['working-directory'] ?? defaultsRun['working-directory']) } : {}),
      },
      ...(j.if !== undefined ? { if: str(j.if) } : {}),
      ...(container ? { container } : {}),
      ...(strategy ? { strategy } : {}),
    };
    jobs.push(job);
  }
  // Validate the job graph
  const keys = new Set(jobs.map((j) => j.key));
  for (const j of jobs) for (const n of j.needs) if (!keys.has(n)) throw new WorkflowError(`${path}: job "${j.key}" needs unknown job "${n}"`);
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byKey = new Map(jobs.map((j) => [j.key, j]));
  const visit = (k: string) => {
    if (done.has(k)) return;
    if (visiting.has(k)) throw new WorkflowError(`${path}: dependency cycle involving job "${k}"`);
    visiting.add(k);
    for (const n of byKey.get(k)?.needs ?? []) visit(n);
    visiting.delete(k);
    done.add(k);
  };
  jobs.forEach((j) => visit(j.key));

  return { name: str(d.name) || path.split('/').pop()!.replace(/\.ya?ml$/, ''), path, on, env: strMap(d.env), jobs };
}

/** Expand a matrix into concrete combinations */
export function expandMatrix(m: MatrixDef): Array<Record<string, unknown>> {
  let combos: Array<Record<string, unknown>> = [{}];
  for (const [k, values] of Object.entries(m.dims)) {
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [k]: v })));
  }
  if (Object.keys(m.dims).length === 0) combos = [];
  const matches = (c: Record<string, unknown>, pattern: Record<string, unknown>) => Object.entries(pattern).every(([k, v]) => JSON.stringify(c[k]) === JSON.stringify(v));
  combos = combos.filter((c) => !m.exclude.some((e) => matches(c, e)));
  for (const inc of m.include) {
    // An include extends every combination matching its original-dimension keys, or is added as a new one
    const dimKeys = Object.keys(inc).filter((k) => k in m.dims);
    const targets = dimKeys.length ? combos.filter((c) => dimKeys.every((k) => JSON.stringify(c[k]) === JSON.stringify(inc[k]))) : [];
    if (targets.length) targets.forEach((t) => Object.assign(t, inc));
    else combos.push({ ...inc });
  }
  if (combos.length > 256) throw new WorkflowError('matrix produces more than 256 jobs');
  return combos;
}

/* ------------------------------ triggers ------------------------------- */

function matchAny(patterns: string[] | undefined, value: string): boolean {
  if (!patterns) return true;
  // GitHub semantics: "!pattern" entries negate earlier matches
  let matched = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (globMatch(p.slice(1), value)) matched = false;
    } else if (globMatch(p, value)) matched = true;
  }
  return matched;
}

export function refMatches(filter: TriggerFilter, ref: string): boolean {
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (filter.tags === undefined && filter.tagsIgnore === undefined) return filter.branches === undefined && filter.branchesIgnore === undefined;
    if (filter.tagsIgnore && matchAny(filter.tagsIgnore, tag)) return false;
    return filter.tags === undefined || matchAny(filter.tags, tag);
  }
  const branch = ref.replace(/^refs\/heads\//, '');
  if ((filter.tags !== undefined || filter.tagsIgnore !== undefined) && filter.branches === undefined && filter.branchesIgnore === undefined) return false;
  if (filter.branchesIgnore && matchAny(filter.branchesIgnore, branch)) return false;
  return filter.branches === undefined || matchAny(filter.branches, branch);
}

export function pathsMatch(filter: TriggerFilter, changed: string[] | null): boolean {
  if (!filter.paths && !filter.pathsIgnore) return true;
  if (changed === null) return true; // unknown (e.g. new branch): run
  if (filter.paths) return changed.some((f) => matchAny(filter.paths, f));
  return changed.some((f) => !matchAny(filter.pathsIgnore, f));
}

/* ----------------------------- expressions ----------------------------- */

export { condition, evaluate, interpolate } from '@lightgit/shared';
