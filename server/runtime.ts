import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, readFileSync, renameSync, writeFileSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PaseoApi } from "@getpaseo/client";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { z } from "zod";
import {
  Acceptance,
  type HandbackPhaseName,
  isDirectorRole,
  type memberLaunch,
  ProductAcceptance,
  type RadarOverrideRecord,
  type RoleName,
  type RoomRecord,
} from "../shared/contracts";
import { allowedModel, isBelowEffortFloor } from "../shared/model-rules.mjs";
import {
  agentTitle,
  namingInstruction,
  renamedWorkspace,
  type WorkKind,
  workspaceNamingInstruction,
  workspaceTitle,
} from "../shared/naming";
import type {
  ObserverConfigSaveInputRecord,
  ObserverConfigStateRecord,
  ObserverConfigTestInputRecord,
  ObserverConfigTestOutputRecord,
  ObserverScanRunInputRecord,
  ObserverScanRunOutputRecord,
} from "../shared/observer-contracts";
import { deliverable, harnessOf, responsibleOwner } from "../shared/operations";
import { isWorkerRole } from "../shared/radar-contracts";
import type { ChooseAccount } from "./account-open";
import { chooseAccount, eligibleAccounts, readPools } from "./account-pools";
import { AccountSweep } from "./account-sweep";
import {
  acceptedContributors,
  authorizeDecision,
  authorizeHandback,
  authorizeRadarOverride,
  describeLifecycle,
  type LiveState,
  summarizeLifecycle,
} from "./authority";
import { effectiveSkills } from "./bundled-skills.mjs";
import { announceAccountLimit, limitKind, quotaReset } from "./claude-limit";
import { ClaudeProjectCatalog } from "./claude-project-catalog.mjs";
import { currentClaudeAccount } from "./claude-runtime.mjs";
import { ClaudeSwitch, type IdleRetirement } from "./claude-switch";
import { failedItemId, findRolloutByItem, stripRolloutFile } from "./codex-rollout";
import { type DecisionFetch, testDecisionEndpoint } from "./decision-model";
import { captureDecisionActor, readDecisionActor } from "./decision-provenance";
import { Evidence, gitCheckoutIdentity, validateAnalysisEvidence, validateEvidence } from "./evidence.mjs";
import {
  effortFloorNotice,
  REQUEST_UNKNOWN,
  regrounding,
  withAssignmentOwner,
  withFirstPrompt,
} from "./instructions";
import {
  evaluateIntegrationProof,
  integrationStamp,
  validateIntegrationCurrentSync,
  validateIntegrationProof,
} from "./integration.mjs";
import { lessonsContext } from "./lessons";
import { lockState } from "./maintenance-lock.mjs";
import { chooseModel } from "./model-choice";
import { modelRouting, readUserLegacyRouting } from "./model-routing.mjs";
import { Obligations } from "./obligations";
import { enqueueObserverAnomaly } from "./observer";
import {
  readObserverConfig,
  readObserverConfigState,
  readObserverRuntimeCredentials,
  saveObserverConfig,
} from "./observer-config";
import { runObserverSweep } from "./observer-sweep";
import { assertNoLinks, verifyProfile } from "./profile-integrity.mjs";
import { skillCatalog } from "./project-skills.mjs";
import { providerSignIn, SignIn } from "./provider-signin";
import { createQuotaReader } from "./quota-readers";
import { RadarEngine, type TimelineEntryLike } from "./radar-engine";
import { type RadarJudgeRunner, resolveSystem2DisplayRoute, type System2VerifierRunner } from "./radar-judge";
import { validateRadarOverrideJustification } from "./radar-rules";
import { scratchCwdRefusal, singletonCreationRefusal } from "./role-gate";
import {
  buildEffectiveRoutingPrompt,
  evaluateRoutingState,
  RoutingCatalogCache,
  type RoutingCollectorDeps,
  readRoutingConfig,
  resetRoutingConfig,
  resolveSingleTier,
  writeRoutingConfig,
} from "./routing";
import { scopedMcpServers } from "./scoped-mcp.mjs";
import { type MemberAgent, type MemberRecord, newTurn, RoomStore } from "./store";
import { AllianceWatcher } from "./watcher";
import { archiveEmptyEphemeralWorkspace } from "./workspace-hygiene";

const exec = promisify(execFile);

interface Profile {
  harness: string;
  role: RoleName;
  home: string;
  osHome: string;
  executable: string;
  files: Record<string, string>;
  skillDirectories: string[];
  skillEntries: string[];
  extensionPaths: string[];
}

interface Manifest {
  home: string;
  root: string;
  profiles: Record<string, Profile>;
}

const VALID_ROLES = new Set<string>(["director", "hq", "supervisor", "lead", "peer", "lens"]);
const VALID_HARNESSES = new Set<string>(["codex", "claude", "pi", "devin", "agy"]);

export function allianceProvider(provider: string): { harness: string; role: RoleName; id: string } | null {
  const base = provider.split("/", 1)[0];
  const parts = base.split("-");
  if (parts.length !== 3 || parts[0] !== "alliance") return null;
  const [, harness, role] = parts;
  if (!VALID_HARNESSES.has(harness) || !VALID_ROLES.has(role)) return null;
  return { harness, role: role as RoleName, id: `${harness}-${role}` };
}

export const MAX_READBACK_PAGES = 40;
export const READBACK_SCAN_MS = 8000;

async function noLinks(path: string) {
  await assertNoLinks(path);
}

async function writeAtomic(path: string, text: string) {
  await noLinks(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

async function gitRoot(cwd: string): Promise<string | null> {
  try {
    const out = await exec("git", ["rev-parse", "--git-common-dir"], { cwd, timeout: 4000 });
    return await realpath(resolve(cwd, out.stdout.trim())).catch(() => null);
  } catch {
    return null;
  }
}

async function mapStatus<T, U>(items: T[], fn: (item: T) => Promise<U>, concurrency = 8): Promise<U[]> {
  const results: U[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

const shellWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
const LAUNCHER = /^exec '((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' --home '((?:[^']|'\\'')*)' "\$@"$/m;
const unquote = (value: string) => value.replaceAll("'\\''", "'");
const usable = (path: string, mode: number) =>
  access(path, mode).then(
    () => true,
    () => false,
  );

export type CliCommand = { command: string; managed: boolean };
export const cliLine = ({ command, managed }: CliCommand) =>
  `Alliance CLI${managed ? " (managed launcher)" : ""}: ${command}`;

export type DaemonInfo = { version: string | null; agentMessageProvenance: boolean };
export type SchedulerClient = PaseoApi & {
  close(): Promise<void>;
  retireIdle?: IdleRetirement;
  stopForAccountSwitch?: (id: string) => Promise<void>;
};
export type ConnectDaemon = (home: string, seen: (daemon: DaemonInfo) => void) => Promise<SchedulerClient>;

const hostModule = <T>(specifier: string): Promise<T> => import(specifier);

const connectDaemon: ConnectDaemon = async (home, seen) => {
  const [{ createPaseoApi }, { DaemonClient }] = await Promise.all([
    hostModule<typeof import("@getpaseo/client")>("@getpaseo/client"),
    hostModule<typeof import("@getpaseo/client/internal/daemon-client")>(
      "@getpaseo/client/internal/daemon-client",
    ),
  ]);
  const installed = JSON.parse(await readFile(join(home, "installation.json"), "utf8"));
  if (installed.home !== home) throw new Error("Installation home mismatch");
  const config = JSON.parse(await readFile(join(installed.paseoHome, "config.json"), "utf8"));
  const client = new DaemonClient({
    url: `ws://${config.daemon.listen}/ws`,
    clientId: "alliance-watcher",
    clientType: "cli",
    password: process.env.ALLIANCE_PASEO_PASSWORD,
    localCredential: () => {
      try {
        const token = readFileSync(join(installed.paseoHome, "local-credential"), "utf8").trim();
        return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
      } catch {
        return undefined;
      }
    },
    connectTimeoutMs: 5000,
    reconnect: { enabled: false },
  });
  const unsubscribe = client.subscribeConnectionStatus((state) => {
    const info = state.status === "connected" ? client.getLastServerInfoMessage() : null;
    if (info)
      seen({
        version: info.version ?? null,
        agentMessageProvenance: info.features?.agentMessageProvenance === true,
      });
  });
  const api = createPaseoApi(client);
  const close = async () => {
    unsubscribe();
    try {
      await api.dispose();
    } finally {
      await client.close();
    }
  };
  try {
    await client.connect();
    client.setReconnectEnabled(true);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  const native = client as typeof client & {
    retireIdleAgentRuntime?: (agentId: string, updatedAt: string) => Promise<{ runtimeRetired?: boolean }>;
  };
  const supportsIdleSwitch =
    (client.getLastServerInfoMessage()?.features as { idleAccountSwitch?: boolean })?.idleAccountSwitch ===
    true;
  const retireRuntime = native.retireIdleAgentRuntime;
  return {
    ...api,
    close,
    stopForAccountSwitch: async (id) => client.cancelAgent(id),
    retireIdle:
      supportsIdleSwitch && retireRuntime
        ? async (id, updatedAt) => (await retireRuntime(id, updatedAt)).runtimeRetired === true
        : undefined,
  };
};

export function sendingRule(daemon: DaemonInfo | null) {
  if (daemon?.agentMessageProvenance)
    return `Paseo ${daemon.version ?? "0.12+"}: \`alliance-work tell\` sends non-interrupting prompts by default; pass \`--interrupt\` only to abort a running turn deliberately.`;
  if (daemon?.version?.startsWith("0.11."))
    return `Paseo ${daemon.version}: send only to idle agents, or pass \`--interrupt\` for an urgent correction.`;
  return "";
}

function ownerState(
  ownerId: string | null,
  members: Array<{ id: string; title: string; archived: boolean; status: string }>,
) {
  if (!ownerId) return { ownerId: null, ownerLabel: "Human", ownerStatus: "human" };
  const owner = members.find((m) => m.id === ownerId);
  if (!owner || owner.archived)
    return { ownerId, ownerLabel: owner?.title ?? ownerId, ownerStatus: "needs-owner" };
  return { ownerId, ownerLabel: owner.title, ownerStatus: owner.status };
}

export class AllianceRuntime {
  readonly home: string;
  readonly reportsDir: string;
  store!: RoomStore;
  obligations!: Obligations;
  watcher!: AllianceWatcher;
  radar!: RadarEngine;
  claudeSwitch!: ClaudeSwitch;
  accountSweep!: AccountSweep;
  private signInTracker?: SignIn;
  private pendingRadarJudgeRunner?: RadarJudgeRunner | null;
  private pendingSystem2Runner?: System2VerifierRunner | null;
  private pendingDecisionFetch?: DecisionFetch | null;
  private routingCatalogCache = new RoutingCatalogCache();

  get signIn() {
    this.signInTracker ??= new SignIn(this.store);
    return this.signInTracker;
  }

  /**
   * The pool selection every open and sweep of this host shares, with ONE quota reader: its cache
   * (60s Claude, 5 min Codex) is what keeps account choices from re-reading every account each time.
   */
  choose: ChooseAccount = (input) => chooseAccount({ ...input, quotaOf: this.quotaOf });
  readonly eligible = eligibleAccounts;
  readonly explicitBinding = async (input: { harness: string; roomId?: string; role?: string }) => {
    const { bindings } = await readPools(this.home);
    const mine = bindings.filter((b) => b.origin !== "legacy-pin" && b.harness === input.harness);
    const alias = input.role === "director" ? "hq" : input.role === "hq" ? "director" : undefined;
    const own =
      (input.roomId ? mine.find((b) => b.scope.kind === "room" && b.scope.id === input.roomId) : undefined) ??
      (input.role ? mine.find((b) => b.scope.kind === "role" && b.scope.role === input.role) : undefined) ??
      (alias ? mine.find((b) => b.scope.kind === "role" && b.scope.role === alias) : undefined) ??
      mine.find((b) => b.scope.kind === "host");
    return own?.accounts.length ? own.accounts : null;
  };
  readonly configured = async (harness: string) =>
    (await readPools(this.home)).pools.some((pool) => pool.harness === harness);

  private quotaReader?: ReturnType<typeof createQuotaReader>;
  private get quotaOf() {
    this.quotaReader ??= createQuotaReader(this.home);
    return this.quotaReader;
  }

  watcherHealth: { checkedAt: string | null; error: string | null } = { checkedAt: null, error: null };
  daemon: DaemonInfo | null = null;
  private sweepTimer?: ReturnType<typeof setTimeout>;
  private sweepClient?: SchedulerClient;
  private pluginApi?: PaseoApi;
  private sweepRound?: Promise<void>;
  private closing = false;
  private manifest!: Manifest;
  private readonly claudeProjectCatalog = new ClaudeProjectCatalog();
  private roomWrite: Promise<unknown> = Promise.resolve();
  private assignmentWrite: Promise<unknown> = Promise.resolve();
  private readonly workspaceArchiveInFlight = new Set<string>();

  constructor(
    home: string,
    private connect: ConnectDaemon = connectDaemon,
  ) {
    this.home = resolve(home || process.env.ALLIANCE_WORK_HOME || join(homedir(), ".alliance-work"));
    this.reportsDir = join(this.home, "reports");
  }

  setPluginApi(api: PaseoApi) {
    this.pluginApi = api;
  }

  setRadarJudgeRunner(runner: RadarJudgeRunner | null | undefined) {
    this.pendingRadarJudgeRunner = runner ?? null;
    this.radar?.setJudgeRunner(runner ?? null);
  }

  setSystem2VerifierRunner(runner: System2VerifierRunner | null | undefined) {
    this.pendingSystem2Runner = runner ?? null;
    this.radar?.setSystem2Runner(runner ?? null);
  }

  setDecisionFetch(fetchFn: DecisionFetch | null | undefined) {
    this.pendingDecisionFetch = fetchFn ?? null;
    this.radar?.setDecisionFetch(fetchFn ?? null);
  }

  async ready() {
    await noLinks(this.home);
    this.manifest = JSON.parse(await readFile(join(this.home, "profiles.json"), "utf8"));
    if (this.manifest.home !== this.home) throw new Error("Alliance manifest belongs to another home");
    this.store = new RoomStore(this.home);
    if (!this.store.readOnly) {
      await noLinks(this.reportsDir);
      await mkdir(this.reportsDir, { recursive: true, mode: 0o700 });
    }
    this.obligations = new Obligations(this.store);
    this.radar = new RadarEngine(this.store, {
      home: this.home,
      root: this.manifest.root,
      manifest: this.manifest,
      judgeRunner: this.pendingRadarJudgeRunner,
      system2Runner: this.pendingSystem2Runner,
      decisionFetch: this.pendingDecisionFetch,
    });
    this.watcher = new AllianceWatcher(this.store, undefined, {
      onAnomaly: (event) => {
        void this.radar
          .handleActivityAnomaly(event, this.pluginApi ?? this.sweepClient ?? null)
          .catch(() => undefined);
      },
      radarAlerts: (agentId) => this.radar.pendingAlerts(agentId),
      onSweepTick: (now) => {
        this.obligations.sweepStale(now);
      },
    });
    this.claudeSwitch = new ClaudeSwitch(this.home, this.store, undefined, undefined, async (member) => {
      const selection = await this.choose({
        home: this.home,
        harness: "claude",
        model: this.store.member(member.id)?.launchModel,
        roomId: member.roomId,
        role: member.role as never,
        current: this.store.member(member.id)?.claudeAccount,
        store: this.store,
      });
      return selection.account;
    });
    this.accountSweep = new AccountSweep(this.home, this.store, this.choose, this.eligible, (id, prompt) => {
      void this.sendFailoverPrompt(id, prompt);
      return true;
    });
    return this;
  }

  private async sendFailoverPrompt(id: string, prompt: string) {
    const api = this.sweepClient ?? this.pluginApi;
    if (!api) return;
    const member = this.store.member(id);
    if (!member || member.archivedAt) return;
    try {
      const live = (await api.agents.ref(id).refresh())?.agent;
      if (!live || live.archivedAt || !deliverable(live)) return;
      const messageId = randomUUID();
      this.store.notePluginMessage(id, messageId, Date.now());
      await api.agents.ref(id).send(prompt, { messageId, activeTurnBehavior: "steer" });
    } catch {
      /* Next sweep rechecks if session is still eligible. */
    }
  }

  async cliCommand(): Promise<CliCommand> {
    const fallback = {
      command: `${shellWord(process.execPath)} ${shellWord(join(this.manifest.root, "scripts/cli.mjs"))} --home ${shellWord(this.home)}`,
      managed: false,
    };
    const installed = await readFile(join(this.home, "installation.json"), "utf8")
      .then(JSON.parse)
      .catch(() => null);
    if (installed?.home !== this.home || typeof installed.binPath !== "string") return fallback;
    const launcher = installed.binPath;
    const text = await readFile(launcher, "utf8").catch(() => "");
    const execMatch = text.includes("# Alliance Work managed launcher") ? LAUNCHER.exec(text) : null;
    if (
      !execMatch ||
      resolve(unquote(execMatch[3])) !== this.home ||
      !(await usable(launcher, constants.X_OK)) ||
      !(await usable(unquote(execMatch[1]), constants.X_OK)) ||
      !(await usable(unquote(execMatch[2]), constants.R_OK))
    )
      return fallback;
    return { command: `${shellWord(launcher)} --home ${shellWord(this.home)}`, managed: true };
  }

  /** Deterministic 60s watcher/observer/account sweep with Paseo-native timeline tracking (zero LLM polling loops). */
  startWatcher(intervalMs = 60_000) {
    if (this.sweepTimer || this.sweepRound || this.closing) return this.sweepRound ?? Promise.resolve();
    if (this.store.readOnly) {
      this.watcherHealth = { checkedAt: new Date().toISOString(), error: this.store.readOnly.message };
      return Promise.resolve();
    }
    let nextDelay = intervalMs;
    const run = async () => {
      if (this.closing || this.store.readOnly) return;
      nextDelay = intervalMs;
      try {
        // An update waiting for idleness holds this lock; starting turns would starve it.
        const lock = await lockState(this.home).catch(() => ({ held: false, stale: false }));
        if (lock.held) {
          this.watcherHealth = {
            checkedAt: new Date().toISOString(),
            error: "Maintenance lock held; scheduled prompts paused until it clears",
          };
          return;
        }
        this.sweepClient ??= await this.connect(this.home, (daemon) => {
          this.daemon = daemon;
        });
        if (this.closing) return;
        const client = this.sweepClient;
        await this.claudeSwitch.sweep(client, client.retireIdle).catch(() => undefined);
        await this.accountSweep.sweep(client, client.retireIdle).catch(() => undefined);
        await this.watcher.sweep(client, this.pluginApi ?? null);
        this.watcherHealth = {
          checkedAt: new Date().toISOString(),
          error: lock.stale
            ? "Stale maintenance lock ignored; the next maintenance command removes it"
            : null,
        };
      } catch (error) {
        this.watcherHealth = {
          checkedAt: new Date().toISOString(),
          error: `Watcher sweep or native connection failed: ${error instanceof Error ? error.message : String(error)}`,
        };
        await this.sweepClient?.close().catch(() => undefined);
        this.sweepClient = undefined;
        if (!this.daemon) nextDelay = Math.min(intervalMs, 5_000);
      } finally {
        this.sweepRound = undefined;
        if (!this.closing) {
          this.sweepTimer = setTimeout(() => {
            this.sweepRound = run();
          }, nextDelay);
          this.sweepTimer.unref?.();
        }
      }
    };
    this.sweepRound = run();
    return this.sweepRound;
  }

  async claudeAccountSessions() {
    if (!this.sweepClient) return [];
    return this.claudeSwitch.sweep(this.sweepClient, this.sweepClient.retireIdle);
  }

  async switchClaudeNow(id: string, selected: string) {
    if (!this.sweepClient) throw new Error("Daemon scheduler connection is unavailable");
    return this.claudeSwitch.switchNow(
      this.sweepClient,
      id,
      selected,
      this.sweepClient.retireIdle,
      this.sweepClient.stopForAccountSwitch,
    );
  }

  private profileFor(identity: { harness: string; role: RoleName; id: string }): Profile | undefined {
    const aliasId =
      identity.role === "director"
        ? `${identity.harness}-hq`
        : identity.role === "hq"
          ? `${identity.harness}-director`
          : null;
    return this.manifest.profiles[identity.id] ?? (aliasId ? this.manifest.profiles[aliasId] : undefined);
  }

  async profile(provider: string) {
    const identity = allianceProvider(provider);
    if (!identity) throw new Error(`Not an Alliance provider: ${provider}`);
    const found = this.profileFor(identity);
    if (!found) throw new Error(`Missing Alliance profile: ${identity.id}`);
    await verifyProfile(found);
    return found;
  }

  async sessionMcpServers(provider: string, cwd?: string) {
    const profile = await this.profile(provider);
    // Paseo sends per-session MCP servers to Codex, Devin ACP, and AGY ACP. Claude merges at launch.
    if (profile.harness !== "codex" && profile.harness !== "devin" && profile.harness !== "agy") return {};
    const servers = await scopedMcpServers(this.home, profile.harness, this.manifest.root, cwd);
    return Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [name, { type: "stdio" as const, ...server }]),
    );
  }

  profiles() {
    return {
      home: this.home,
      profiles: Object.entries(this.manifest.profiles).map(([id, profile]) => ({
        id,
        home: profile.home,
        skills: profile.skillDirectories.length,
      })),
    };
  }

  async modelCatalog(roomId: string, harness: string, role: RoleName, paseo: PaseoApi) {
    const room = this.store.room(roomId);
    const provider = `alliance-${harness}-${role}`;
    if (harness === "claude") {
      const models = await this.claudeProjectCatalog.list(this.manifest.root, this.home, room.id, role, () =>
        this.profile(provider),
      );
      if (models) return models;
    }
    const result = await paseo.providers.listModels(provider, { cwd: room.cwd });
    if (result.error || !result.models) throw new Error(result.error || "Provider model catalog unavailable");
    if (harness === "devin" && !result.models.length)
      throw new Error(
        `Devin offered no models. Check the isolated login with alliance-work login devin ${role}, then refresh this provider.`,
      );
    if (harness === "agy") {
      const gemini = result.models.filter((entry) => allowedModel("agy", entry.id));
      if (!gemini.length)
        throw new Error(
          `AGY offered no Gemini models. Sign in with alliance-work login agy ${role} or alliance-work auth agy --from <token-path>, then refresh this provider.`,
        );
      return gemini;
    }
    return result.models;
  }

  installedHarnesses() {
    return new Set(Object.values(this.manifest.profiles).map((profile) => profile.harness));
  }
  private routingCollectorDeps(
    paseo?: PaseoApi,
    options: { forceRefresh?: boolean; roomId?: string } = {},
  ): RoutingCollectorDeps {
    const api = paseo ?? this.pluginApi;
    const room =
      (options.roomId ? this.store.rooms().find((r) => r.id === options.roomId) : undefined) ??
      this.store.rooms()[0];
    return {
      home: this.home,
      root: this.manifest.root,
      installedHarnesses: this.installedHarnesses(),
      members: this.store.members(),
      forceRefresh: options.forceRefresh,
      listCatalog: api
        ? async (harness, role) => {
            if (room) return this.modelCatalog(room.id, harness, role, api);
            const provider = `alliance-${harness}-${role}`;
            const result = await api.providers.listModels(provider, { cwd: this.home });
            if (result.error || !result.models)
              throw new Error(result.error || "Provider model catalog unavailable");
            return result.models;
          }
        : undefined,
    };
  }
  async routingState(paseo?: PaseoApi, options: { forceRefresh?: boolean; roomId?: string } = {}) {
    const legacyMarkdown = await readUserLegacyRouting(this.home);
    const state = await evaluateRoutingState(this.routingCollectorDeps(paseo, options), {
      cache: this.routingCatalogCache,
      legacyMarkdown,
    });
    return { ...state, saved: this.store.legacyModelPolicies() };
  }
  async saveRouting(input: unknown, revision?: string, paseo?: PaseoApi) {
    await writeRoutingConfig(this.home, this.manifest.root, input, revision);
    return this.routingState(paseo, { forceRefresh: false });
  }
  async resetRouting(revision?: string, paseo?: PaseoApi) {
    await resetRoutingConfig(this.home, this.manifest.root, revision);
    return this.routingState(paseo, { forceRefresh: false });
  }
  async resolveRoute(tierId: string, role?: RoleName, paseo?: PaseoApi, forceRefresh = false) {
    return resolveSingleTier(
      this.routingCollectorDeps(paseo, { forceRefresh }),
      tierId,
      role,
      this.routingCatalogCache,
    );
  }

  async selectModel(roomId: string, provider: string, paseo: PaseoApi, model?: string, effort?: string) {
    const identity = allianceProvider(provider);
    if (!identity) throw new Error("Not an Alliance provider");
    const catalog = await this.modelCatalog(roomId, identity.harness, identity.role, paseo);
    const configured = await readRoutingConfig(this.home, this.manifest.root)
      .then(
        (res) => res.config.economical?.[identity.harness as keyof NonNullable<typeof res.config.economical>],
      )
      .catch(() => undefined);
    return chooseModel(identity.role, identity.harness, catalog, model, effort, configured);
  }

  private async findRoom(cwd: string): Promise<RoomRecord | null> {
    const path = await realpath(cwd);
    const rooms = this.store.rooms();
    const exact = rooms.find((room) => room.cwd === path);
    if (exact) return exact;
    const common = await gitRoot(path);
    const matches = common
      ? (
          await Promise.all(rooms.map(async (room) => ((await gitRoot(room.cwd)) === common ? room : null)))
        ).filter((room): room is RoomRecord => Boolean(room))
      : [];
    if (matches.length === 1) return matches[0];
    if (matches.length)
      throw new Error("Several rooms match this worktree. Add this checkout explicitly to choose its room.");
    return null;
  }

  async peekRoom(cwd: string): Promise<RoomRecord | null> {
    return this.findRoom(cwd).catch(() => null);
  }

  async roomFor(cwd: string): Promise<RoomRecord> {
    const room = await this.findRoom(cwd);
    if (!room) throw new Error("No Alliance room exists for this checkout");
    return room;
  }

  private serializeRoom<T>(write: () => Promise<T>): Promise<T> {
    const next = this.roomWrite.then(write);
    this.roomWrite = next.catch(() => {});
    return next;
  }

  async ensureRoom(cwd: string, paseo: PaseoApi, workspaceId?: string | null) {
    return this.serializeRoom(async () => {
      const existing = await this.findRoom(cwd);
      return existing ?? this.saveRoom({ cwd, title: basename(cwd), mission: "" }, paseo, workspaceId);
    });
  }

  async createRoom(input: { title: string; cwd: string; mission: string }, paseo: PaseoApi) {
    return this.serializeRoom(() => this.saveRoom(input, paseo));
  }

  private async saveRoom(
    input: { title: string; cwd: string; mission: string },
    paseo: PaseoApi,
    workspaceId?: string | null,
  ) {
    if (!isAbsolute(input.cwd)) throw new Error("Project directory must be absolute");
    const cwd = await realpath(input.cwd);
    if (!(await lstat(cwd)).isDirectory()) throw new Error("Project directory is not a directory");
    const existing = this.store.rooms().find((room) => room.cwd === cwd);
    if (existing) return existing;
    const workspace = workspaceId ? paseo.workspaces.ref(workspaceId) : await paseo.workspaces.open(cwd);
    const native = await workspace.refresh();
    if (!native) throw new Error("Native workspace is unavailable");
    const title =
      native.title?.trim() ||
      workspaceTitle(input.title.trim() || native.projectDisplayName || basename(cwd));
    if (!native.title?.trim()) await workspace.setTitle(title);
    const id = randomUUID();
    const room: RoomRecord = {
      id,
      title,
      nativeTitle: title,
      cwd,
      workspaceId: workspace.id,
      mission: input.mission,
      artifacts: join(this.home, "rooms", id),
      createdAt: new Date().toISOString(),
    };
    await writeAtomic(
      join(room.artifacts, "mission.md"),
      `# ${room.title}\n\n${room.mission}\n\nProject: ${room.cwd}\n`,
    );
    this.store.addRoom(room);
    return room;
  }

  async nameRoom(input: { cwd: string; kind: WorkKind; task: string }, paseo: PaseoApi) {
    return this.serializeRoom(async () => {
      const room = await this.roomFor(input.cwd);
      const workspace = paseo.workspaces.ref(room.workspaceId);
      const native = await workspace.refresh();
      if (!native) throw new Error("Native workspace is unavailable");
      const title = renamedWorkspace(
        native.title?.trim() || room.title,
        input.kind,
        input.task,
        this.store
          .rooms()
          .filter((other) => other.id !== room.id)
          .map((other) => other.title),
      );
      await workspace.setTitle(title);
      this.store.setRoomTitle(room.id, title);
      return { title };
    });
  }

  async instruction(provider: string, cwd: string, paseo?: PaseoApi) {
    const profile = await this.profile(provider);
    const room = paseo ? await this.ensureRoom(cwd, paseo) : await this.roomFor(cwd);
    const instructions = await readFile(join(profile.home, "root-instructions.md"), "utf8");
    return `${instructions}\n\n${await this.roomInstruction(room, cwd, profile, paseo)}`;
  }

  async devinContext(agentId: string, room: RoomRecord, cwd: string, profile: Profile, paseo?: PaseoApi) {
    const key = createHash("sha256").update(agentId).digest("hex");
    const path = join(this.home, "devin-context", `${key}.md`);
    await writeAtomic(path, await this.roomInstruction(room, cwd, profile, paseo ?? this.pluginApi));
    return path;
  }

  async agyContext(agentId: string, room: RoomRecord, cwd: string, profile: Profile, paseo?: PaseoApi) {
    const key = createHash("sha256").update(agentId).digest("hex");
    const path = join(this.home, "agy-context", `${key}.md`);
    await writeAtomic(path, await this.roomInstruction(room, cwd, profile, paseo ?? this.pluginApi));
    return path;
  }

  private async roomInstruction(room: RoomRecord, cwd: string, profile: Profile, paseo?: PaseoApi) {
    const skills = skillCatalog(await effectiveSkills(cwd, profile));
    const sending = sendingRule(this.daemon);
    const lessons = await lessonsContext(room.cwd, profile.role, this.home);
    const creates = isDirectorRole(profile.role) || profile.role === "lead";
    const isDirector = isDirectorRole(profile.role);
    let routing = "";
    let exampleProvider = "alliance-codex-peer/gpt-6.2-sol";
    if (creates) {
      try {
        const state = await this.routingState(paseo, { roomId: room.id });
        routing = buildEffectiveRoutingPrompt(state);
        const standard = state.resolved.find((tier) => tier.tierId === "code-standard")?.selected[0];
        const firstAny = state.resolved.find((tier) => tier.selected.length > 0)?.selected[0];
        if (standard?.provider) exampleProvider = standard.provider;
        else if (firstAny?.provider) exampleProvider = firstAny.provider;
      } catch {
        routing = await modelRouting(this.home, this.manifest.root);
      }
    }
    const naming = namingInstruction(profile.role);
    return `# Current Alliance room\nRoom: ${room.id}\nTitle: ${room.title}\n${workspaceNamingInstruction}\nMission: ${room.mission || "Follow the Human's assignment in this conversation."}\nProject: ${room.cwd}\nDurable assignments and candidate reports/manifests: ${room.artifacts}\n${isDirector ? `Deep technical reports directory for Human: ${this.reportsDir}\n` : ""}${creates ? `Delegate on this host using native Paseo create_agent with native JSON arguments: { title, provider, initialPrompt, settings } (plus optional workspaceId from create_workspace for another repo or git worktree). Provider value is alias/model (e.g. ${exampleProvider}). Owner roles (director and lead) have a "high" effort floor. ${naming}\n` : ""}${routing ? `\n${routing}\n` : ""}\nOnly the enabled skills listed below are selected for this runtime.\n${skills}\n\n${lessons ? `${lessons}\n\n` : ""}${cliLine(await this.cliCommand())} Use its handback/verify/accept/tell commands. Run --help for exact arguments.${sending ? `\n\n${sending}` : ""}`;
  }

  private syncAssignmentOwner(path: string, ownerId: string | null) {
    const work = this.assignmentWrite.then(async () => {
      const text = await readFile(path, "utf8").catch(() => null);
      if (!text) return;
      const updated = withAssignmentOwner(text, ownerId);
      if (updated) await writeAtomic(path, updated);
    });
    this.assignmentWrite = work.catch(() => {});
    return work;
  }

  async bind(agent: MemberAgent) {
    const identity = allianceProvider(agent.provider);
    if (!identity) return;
    const existing = this.store.member(agent.id);
    if (existing?.assignment) {
      const updates: Partial<MemberRecord> = {};
      if (agent.parentAgentId) {
        updates.parentId = agent.parentAgentId;
        updates.cwd = agent.cwd;
      }
      if (agent.workspaceId && agent.workspaceId !== existing.workspaceId) {
        updates.workspaceId = agent.workspaceId;
      }
      if (Object.keys(updates).length) {
        this.store.updateMember(agent.id, updates);
        if (agent.parentAgentId) {
          const updated = this.store.member(agent.id);
          if (updated) await this.syncAssignmentOwner(updated.assignment, responsibleOwner(updated));
        }
      }
      return;
    }
    const room = await this.roomFor(agent.cwd);
    const assignment = join(room.artifacts, "assignments", `${agent.id}.md`);
    const initialOwner = (existing ? responsibleOwner(existing) : null) ?? agent.parentAgentId ?? "Human";
    await writeAtomic(
      assignment,
      `# Native assignment ${agent.id}\n\nOwner: ${initialOwner}\nAgent: ${agent.id}\nCheckout: ${agent.cwd}\n\nThe native conversation is the authority for the Human's outcome and subsequent direction.\nRead get_agent_activity for this agent; save acceptance conditions and substantive handbacks here or link the owner's brief.\n${REQUEST_UNKNOWN}\n`,
    );
    if (existing) {
      this.store.updateMember(agent.id, {
        assignment,
        cwd: agent.cwd,
        workspaceId: agent.workspaceId ?? existing.workspaceId,
        parentId: agent.parentAgentId ?? existing.parentId,
      });
      return;
    }
    this.store.saveMember({
      id: agent.id,
      roomId: room.id,
      role: identity.role,
      provider: agent.provider,
      parentId: agent.parentAgentId,
      assignment,
      cwd: agent.cwd,
      workspaceId: agent.workspaceId ?? null,
      lastOutcome: null,
      resultPath: null,
      decision: "open",
      decisionEvidence: null,
      handbackPhase: "active",
      launchKey: null,
      launchHash: null,
    });
  }

  async launch(input: RpcInput<typeof memberLaunch>, paseo: PaseoApi) {
    const room = this.store.room(input.roomId);
    const provider = `alliance-${input.harness}-${input.role}`;
    await this.profile(provider);
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const previous = this.store.byLaunch(room.id, input.key);
    if (previous && previous.launchHash !== hash)
      throw new Error("Launch key already belongs to a different assignment");
    if (!previous) {
      const singleton = await singletonCreationRefusal({ provider, cwd: room.cwd }, paseo, this);
      if (singleton) throw new Error(singleton);
      const scratch = await scratchCwdRefusal({ provider, cwd: room.cwd, roomId: room.id }, paseo, this);
      if (scratch) throw new Error(scratch);
    }
    const selected = await this.selectModel(
      room.id,
      provider,
      paseo,
      previous?.launchModel ?? input.model,
      previous?.launchEffort ?? input.thinking,
    );
    const id = previous?.id ?? randomUUID();
    const assignment = join(room.artifacts, "assignments", `${id}.md`);
    if (!previous) {
      await writeAtomic(
        assignment,
        `# Assignment ${id}\n\nRole: ${input.role}\nModel: ${provider}/${selected.model}\nEffort: ${selected.thinkingOptionId ?? "provider default"}\n\n${input.prompt}\n`,
      );
      this.store.saveMember({
        id,
        roomId: room.id,
        role: input.role,
        provider,
        parentId: null,
        assignment,
        cwd: room.cwd,
        workspaceId: room.workspaceId,
        lastOutcome: null,
        resultPath: null,
        decision: "open",
        decisionEvidence: null,
        handbackPhase: "active",
        launchKey: input.key,
        launchHash: hash,
        launchModel: selected.model,
        launchEffort: selected.thinkingOptionId,
      });
    }
    const workspace = paseo.workspaces.ref(room.workspaceId);
    await workspace.agents.create({
      agentId: id,
      idempotencyKey: `alliance/${room.id}/${input.key}`,
      title: agentTitle(room.title, input.role),
      config: {
        provider: `${provider}/${selected.model}`,
        thinkingOptionId: selected.thinkingOptionId,
        modeId: input.mode ?? (input.harness === "codex" ? "auto" : undefined),
      },
      prompt: `${input.prompt}\n\nDurable assignment: ${assignment}. Keep reports/manifests in ${room.artifacts}/candidates; large scratch stays in $TMPDIR. To hand back, run \`alliance-work handback --phase review --reason TEXT\` (or \`--phase blocked\`) and end your turn.`,
    });
    return { agentId: id };
  }

  accountSwitched(id: string, switched: { from: string; to: string; text: string }) {
    if (!this.store.member(id)) return;
    this.store.updateMember(id, { lastAccountSwitch: { at: Date.now(), ...switched } });
  }

  async recoveryContext(id: string) {
    const member = this.store.member(id);
    if (!member) return "";
    const open = this.obligations.list({ ownerId: id });
    const lines = [
      `Assignment: ${member.assignment}`,
      `Handback phase: ${member.handbackPhase ?? "active"}`,
      ...(open.length
        ? [`Active P0/milestone obligations: ${open.map((o) => `${o.key}[${o.scope}]`).join(", ")}`]
        : []),
    ];
    const notice = regrounding(member);
    if (notice) lines.push(notice);
    return lines.join("\n");
  }

  static formatPokeTellPayload(message: string): string {
    return [
      "[Caller: poke — Paseo MCP Gateway]",
      "Respond concisely with ONLY this mandatory JSON block (no raw hashes, no verbose prose):",
      '{"status": "...", "p0_repo": "...", "active_lead": "...", "human_tradeoff_required": false}',
      "If and ONLY if human_tradeoff_required is true, attach ONE short question on a single line below the JSON block to forward to the Human; otherwise attach no extra text.",
      "",
      message,
    ].join("\n");
  }

  async tell(
    id: string,
    message: string,
    options: { interrupt?: boolean; actorId?: string | null; caller?: string } = {},
    paseo: PaseoApi,
  ) {
    const trimmed = message.trim();
    if (!trimmed) throw new Error("Message cannot be empty");
    if (trimmed === "-")
      throw new Error('Refusing bare "-": pass a message string or use --file <path> instead of stdin.');
    const member = this.store.member(id);
    if (!member) throw new Error(`Unknown Alliance member: ${id}`);
    if (options.actorId) {
      const actor = this.store.member(options.actorId);
      if (actor?.role === "supervisor" && !isDirectorRole(member.role)) {
        throw new Error(
          `Supervisor ${actor.id} is read-only and may only report to the Director; steering ${member.role} ${id} is forbidden.`,
        );
      }
    }
    const callerTag = options.caller?.trim().toLowerCase();
    if (callerTag === "poke" && !isDirectorRole(member.role)) {
      throw new Error(`Caller "poke" may only message the singleton Director/HQ, not ${member.role} ${id}.`);
    }
    if (member.archivedAt)
      throw new Error(`Member ${id} is archived; hand off or start a fresh session instead of messaging it.`);
    if (member.cwd) {
      const exists = await lstat(member.cwd)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!exists)
        throw new Error(
          `Member ${id}'s checkout (${member.cwd}) no longer exists; start a fresh session in a valid checkout.`,
        );
    }
    const handle = paseo.agents.ref(id);
    const live = await handle.refresh();
    if (!live?.agent) throw new Error(`Agent ${id} is unavailable`);
    if (live.agent.archivedAt) throw new Error(`Agent ${id} is archived`);
    if (live.agent.pendingPermissions?.length)
      throw new Error(`Agent ${id} has a pending permission request; resolve it before sending prompts`);
    const mode = options.interrupt ? ("interrupt" as const) : ("steer" as const);
    const messageId = randomUUID();
    const recover = regrounding(member);
    const body = callerTag === "poke" ? AllianceRuntime.formatPokeTellPayload(trimmed) : trimmed;
    const payload = recover ? `${body}\n\n${recover}` : body;
    this.store.notePluginMessage(id, messageId, Date.now());
    await handle.send(payload, { messageId, activeTurnBehavior: mode });
    if (recover) this.store.toldCompaction(id);
    return { sent: true as const, mode };
  }

  async handback(
    id: string,
    phase: HandbackPhaseName,
    reason: string,
    actorId: string | null | undefined,
    paseo?: PaseoApi,
  ) {
    if (actorId === undefined)
      throw new Error(
        `This Alliance CLI does not identify who is recording handback. Run with: ${(await this.cliCommand()).command}`,
      );
    authorizeHandback(this.store, id, actorId);
    const now = Date.now();
    this.store.updateMember(id, {
      handbackPhase: phase,
      handbackReason: reason,
      handbackAt: now,
      ...(phase === "active" ? { humanEscalation: undefined, quiescentReminder: undefined } : {}),
    });
    if (phase === "review") {
      const latest = this.store.member(id);
      await this.radar
        ?.evaluateHandback({
          agentId: id,
          turnId: latest?.lastTurnId ?? null,
          phase,
          handbackReason: reason,
          paseo: paseo ?? this.pluginApi ?? this.sweepClient ?? null,
        })
        .catch(() => undefined);
    }
    return { saved: true as const, phase, reason, at: now };
  }

  async changeMemberOwner(
    id: string,
    ownerId: string | null,
    revision: number,
    evidence: string,
    paseo: PaseoApi,
  ) {
    const member = this.store.member(id);
    if (!member) throw new Error("Unknown Alliance member");
    if (ownerId === id) throw new Error("A member cannot own itself");
    if (ownerId !== null) {
      const target = this.store.member(ownerId);
      if (!target || target.archivedAt) throw new Error("New owner must be an active Alliance member");
      if (target.role === "supervisor" || target.role === "lens")
        throw new Error(`Role ${target.role} cannot own delegated members`);
      const live = await paseo.agents.ref(ownerId).refresh();
      if (!live?.agent || live.agent.archivedAt) throw new Error("New owner is unavailable in Paseo");
    }
    if (!isAbsolute(evidence)) throw new Error("Evidence must be an absolute regular file");
    await noLinks(evidence);
    const stat = await lstat(evidence);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw new Error("Evidence must be a regular file of at most 4 MiB");
    this.store.saveOwnership(
      id,
      { ownerId, revision: revision + 1, evidence, at: new Date().toISOString() },
      revision,
    );
    await this.syncAssignmentOwner(member.assignment, ownerId);
    return { saved: true as const };
  }

  async resume(id: string, prompt: string, paseo: PaseoApi) {
    const member = this.store.member(id);
    if (!member) throw new Error("Unknown Alliance member");
    const agent = paseo.agents.ref(id);
    const live = await agent.refresh();
    if (!live) throw new Error("Agent is unavailable; its assignment remains open");
    if (["running", "starting", "initializing"].includes(live.agent.status))
      throw new Error("Agent is already working. Use `alliance-work tell` intentionally.");
    if ((live.agent.pendingPermissions ?? []).length)
      throw new Error("Resolve the pending permission in the native agent chat first");
    if (!deliverable(live.agent))
      throw new Error("Recipient must be idle or closed, and unarchived; no prompt sent");
    const messageId = randomUUID();
    const recover = regrounding(member);
    this.store.notePluginMessage(id, messageId, Date.now());
    await agent.send(
      `${prompt}\n\n${recover ? `${recover}\n\n` : ""}Resume assignment ${member.assignment || "in this conversation"}. Check prior results before repeating side effects.`,
      { messageId, activeTurnBehavior: "steer" },
    );
    if (recover) this.store.toldCompaction(id);
    return { sent: true as const };
  }

  async startTurn(agent: MemberAgent, turnId: string | null, paseo?: PaseoApi) {
    if (!allianceProvider(agent.provider)) return;
    if (!this.store.member(agent.id)) await this.bind(agent);
    const member = this.store.member(agent.id);
    if (!member) return;
    const isFirstTurn = !member.lastTurnId && !member.turnStartedAt;
    const now = Date.now();
    this.store.updateMember(agent.id, newTurn(turnId, now));
    this.watcher?.activity.noteTurnStarted(agent.id, turnId, now);
    let liveEffort: string | undefined;
    let liveModel: string | undefined;
    if (paseo) {
      const live = await paseo.agents
        .ref(agent.id)
        .refresh()
        .then((r) => r?.agent)
        .catch(() => null);
      const effort = live?.effectiveThinkingOptionId ?? undefined;
      const model = live?.runtimeInfo?.model ?? live?.model ?? member.launchModel ?? member.provider;
      liveEffort = effort;
      liveModel = model;
      if (effort && isBelowEffortFloor(member.role, effort)) {
        const message = effortFloorNotice(member.role, model, effort);
        this.store.updateMember(agent.id, {
          effortWarning: { model, effort, expected: "high", at: now, told: false, message },
        });
        enqueueObserverAnomaly(
          this.store,
          member,
          { kind: "effort", topic: `effort:${agent.id}:${effort}`, what: message },
          now,
        );
      } else if (effort && member.effortWarning) {
        this.store.updateMember(agent.id, { effortWarning: undefined });
      }
    }
    if (isFirstTurn && isWorkerRole(member.role)) {
      await this.radar
        ?.evaluateBrief({
          agentId: agent.id,
          turnId,
          paseo: paseo ?? this.pluginApi ?? this.sweepClient ?? null,
          liveEffort,
          liveModel,
        })
        .catch(() => undefined);
    }
  }

  async endTurn(agent: MemberAgent, turnId: string | null, outcome: PluginTurnOutcome, paseo?: PaseoApi) {
    if (!allianceProvider(agent.provider)) return;
    if (!this.store.member(agent.id)) await this.bind(agent);
    const member = this.store.member(agent.id);
    if (!member) return;
    const now = Date.now();
    this.watcher?.activity.noteTurnEnded(agent.id, turnId, now);
    let compactionsSeen = 0;
    let sawAssistantContent = false;
    let firstPromptText: string | null = null;
    let timelineEntries: TimelineEntryLike[] = [];
    if (paseo) {
      try {
        const ref = paseo.agents.ref(agent.id);
        const page = await ref.timeline.refetch({
          direction: "tail",
          limit: 100,
          projection: "canonical",
        });
        if (!page.error && !page.gap) {
          timelineEntries = page.entries as TimelineEntryLike[];
          for (const entry of page.entries) {
            if (turnId && entry.turnId && entry.turnId !== turnId) continue;
            const item = entry.item as { type?: string; text?: string };
            if (item.type === "compaction") compactionsSeen += 1;
            if (item.type === "assistant_message" && item.text?.trim()) sawAssistantContent = true;
            if (item.type === "tool_call") sawAssistantContent = true;
            if (item.type === "user_message" && item.text?.trim() && firstPromptText === null) {
              firstPromptText = item.text;
            }
          }
        }
      } catch {
        /* Readback is best-effort; never wedges turn completion. */
      }
    }

    if (firstPromptText && member.assignment) {
      const prior = await readFile(member.assignment, "utf8").catch(() => "");
      const filled = withFirstPrompt(prior, turnId, firstPromptText);
      if (filled) await writeAtomic(member.assignment, filled).catch(() => undefined);
    }

    if (compactionsSeen > 0) {
      this.store.noteCompaction(agent.id, turnId);
      const updated = this.store.member(agent.id);
      if (updated && (updated.compactions?.count ?? 0) >= 2) {
        enqueueObserverAnomaly(
          this.store,
          updated,
          {
            kind: "compaction",
            topic: `compaction:${agent.id}:${updated.compactions?.count}`,
            what: `${updated.role} ${agent.id} has compacted ${updated.compactions?.count} times; consider fresh-session rotation at the next milestone boundary.`,
          },
          now,
        );
      }
    }

    if (outcome.kind === "completed") {
      this.signIn.recovered(agent.id);
      const empty = paseo ? !sawAssistantContent : false;
      const nextStreak = empty ? (member.emptyStreak ?? 0) + 1 : 0;
      this.store.updateMember(agent.id, {
        lastOutcome: "completed",
        lastTurnId: turnId ?? member.lastTurnId ?? null,
        lastTurnEndedAt: now,
        activeTurnStartedAt: null,
        lastTurnEmpty: empty,
        emptyStreak: nextStreak,
        stall: undefined,
        limited: undefined,
        lastSuccessfulTurn: { endedAt: now, provider: member.provider, model: member.launchModel },
      });
      const latest = this.store.member(agent.id);
      if (latest && (isWorkerRole(latest.role) || (isDirectorRole(latest.role) && !empty))) {
        await this.radar
          ?.evaluateHandback({
            agentId: agent.id,
            turnId: turnId ?? latest.lastTurnId ?? null,
            phase: latest.handbackPhase ?? "active",
            handbackReason: latest.handbackReason ?? null,
            paseo: paseo ?? this.pluginApi ?? this.sweepClient ?? null,
            timelineEntries,
          })
          .catch(() => undefined);
      }
      return;
    }

    if (outcome.kind === "failed") {
      const errorText = outcome.error?.message ?? "Turn failed";
      if (providerSignIn(errorText)) {
        this.signIn.failed(agent.id, errorText);
      } else if (limitKind(errorText)) {
        const until = quotaReset(errorText, now) ?? now + 3_600_000;
        const harness = harnessOf(member.provider);
        const account =
          harness === "claude"
            ? ((await currentClaudeAccount(this.home, agent.id).catch(() => null)) ?? member.claudeAccount)
            : harness === "codex"
              ? member.codexAccount
              : undefined;
        this.store.updateMember(agent.id, {
          limited: { until, messageId: null, ...(account ? { account } : {}) },
        });
        await announceAccountLimit(this.store, this.home, agent.id, now);
      } else if (harnessOf(member.provider) === "codex" && errorText.includes("invalid_encrypted_content")) {
        await this.repairCodexThread(agent, errorText, paseo).catch(() => undefined);
      }
      this.store.updateMember(agent.id, {
        lastOutcome: `failed: ${errorText.slice(0, 200)}`,
        lastTurnId: turnId ?? member.lastTurnId ?? null,
        lastTurnEndedAt: now,
        activeTurnStartedAt: null,
        stall: undefined,
      });
      return;
    }

    this.store.updateMember(agent.id, {
      lastOutcome: `canceled: ${outcome.reason}`,
      lastTurnId: turnId ?? member.lastTurnId ?? null,
      lastTurnEndedAt: now,
      activeTurnStartedAt: null,
      stall: undefined,
    });
  }

  private async repairCodexThread(agent: MemberAgent, error: string, paseo?: PaseoApi) {
    const member = this.store.member(agent.id);
    const identity = allianceProvider(agent.provider);
    const profile = identity ? this.profileFor(identity) : undefined;
    if (!member || !profile) return;
    const item = failedItemId(error);
    const rollout =
      item && member.codexRepair?.item !== item ? await findRolloutByItem(profile.home, item) : null;
    const dropped = rollout ? await stripRolloutFile(rollout) : 0;
    if (!dropped) {
      this.store.updateMember(agent.id, {
        codexRepair: { item: item ?? "unknown", at: Date.now(), dropped: 0, stuck: true },
      });
      return;
    }
    this.store.updateMember(agent.id, { codexRepair: { item: item as string, at: Date.now(), dropped } });
    const live = paseo ? (await paseo.agents.ref(agent.id).refresh())?.agent : undefined;
    if (live?.status === "idle" && !live.activeTurn)
      await this.sweepClient?.retireIdle?.(agent.id, new Date(live.updatedAt).toISOString());
  }

  async archived(
    id: string,
    options?: { workspaceId?: string | null; cwd?: string | null; paseo?: PaseoApi },
  ) {
    if (this.store.readOnly) return;
    const member = this.store.member(id);
    if (member) {
      this.store.updateMember(id, {
        archivedAt: new Date().toISOString(),
        handbackPhase: "archived",
        activeTurnStartedAt: null,
        stall: undefined,
        approvals: undefined,
        supervisorHealth: undefined,
        humanEscalation: undefined,
        ...(options?.workspaceId && !member.workspaceId ? { workspaceId: options.workspaceId } : {}),
      });
      this.watcher?.activity.noteArchived(id);
    }
    const api = options?.paseo ?? this.pluginApi ?? this.sweepClient;
    if (!api) return;
    await archiveEmptyEphemeralWorkspace({
      allianceHome: this.home,
      readOnly: Boolean(this.store.readOnly),
      store: this.store,
      paseo: api,
      agentId: id,
      excludeAgentId: id,
      workspaceId: options?.workspaceId ?? member?.workspaceId ?? null,
      cwd: options?.cwd ?? member?.cwd ?? null,
      roomId: member?.roomId ?? null,
      inFlight: this.workspaceArchiveInFlight,
    });
  }

  async list(paseo: PaseoApi, options?: { readOnly?: boolean }) {
    if (!options?.readOnly && !this.store.readOnly) {
      await mapStatus(this.store.rooms(), async (room) => {
        if (room.nativeTitle === undefined || room.title !== room.nativeTitle) return;
        try {
          const native = await paseo.workspaces.ref(room.workspaceId).refresh();
          if (native?.title && native.title !== room.title)
            this.store.updateRoomTitle(room.id, room.title, native.title);
        } catch {
          /* Non-fatal title sync failure. */
        }
      });
    }
    const storedMembers = this.store.members();
    const members = await mapStatus(storedMembers, async (member) => {
      try {
        const refreshed = await paseo.agents.ref(member.id).refresh();
        const agent = refreshed?.agent;
        const liveModel = agent?.runtimeInfo?.model ?? agent?.model ?? null;
        const liveEffort = agent?.effectiveThinkingOptionId ?? undefined;
        const effortWarning = isBelowEffortFloor(member.role, liveEffort)
          ? member.effortWarning &&
            member.effortWarning.effort === liveEffort &&
            member.effortWarning.model === (liveModel ?? member.launchModel ?? member.provider)
            ? member.effortWarning
            : {
                model: liveModel ?? member.launchModel ?? member.provider,
                effort: liveEffort as string,
                expected: "high" as const,
                at: member.effortWarning?.at ?? Date.now(),
                told: false,
                message: effortFloorNotice(
                  member.role,
                  liveModel ?? member.launchModel ?? member.provider,
                  liveEffort as string,
                ),
              }
          : liveEffort
            ? undefined
            : member.effortWarning;
        return {
          ...member,
          effortWarning,
          title: agent?.title ?? member.role,
          model: liveModel,
          selectedModel: agent?.model ?? null,
          runtimeModel: agent?.runtimeInfo?.model ?? null,
          updatedAt: agent?.updatedAt ? String(agent.updatedAt) : null,
          archived: agent ? agent.archivedAt != null : Boolean(member.archivedAt),
          status: agent?.pendingPermissions?.length
            ? "awaiting_permission"
            : (agent?.status ?? "unavailable"),
          error: agent?.lastError ?? null,
        };
      } catch (error) {
        return {
          ...member,
          title: member.role,
          model: null,
          selectedModel: null,
          runtimeModel: null,
          updatedAt: null,
          archived: Boolean(member.archivedAt),
          status: "unknown",
          error: (error as Error).message,
        };
      }
    });

    const latest = new Map<string, NonNullable<MemberRecord["lastAcceptance"]>>();
    for (const room of this.store.rooms()) {
      const directory = join(room.artifacts, "dispositions");
      const names = await readdir(directory).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const name of names.filter((n) => n.endsWith(".json"))) {
        try {
          const d = JSON.parse(await readFile(join(directory, name), "utf8"));
          if (!d.agentId || !d.at || !["accepted", "rejected", "closed"].includes(d.decision)) continue;
          const parsed = Acceptance.safeParse({
            decision: d.decision,
            kind: d.verification?.kind ?? null,
            candidate: d.candidate,
            target: d.verification?.target ?? null,
            at: d.at,
            evidence: join(directory, name),
            product: d.product,
            decisionActor: readDecisionActor(d),
            decidedBy: d.decidedBy,
            authorizedBy: d.authorizedBy,
            source: d.source,
            radarOverride: d.radarOverride,
          });
          if (parsed.success && (latest.get(d.agentId)?.at ?? "") < parsed.data.at)
            latest.set(d.agentId, parsed.data);
        } catch {
          /* Ignore corrupt disposition files. */
        }
      }
    }

    const now = Date.now();
    const lifecycles = members.map((member) => {
      const live: LiveState = {
        status: member.status,
        archived: member.archived,
        permissions: member.status === "awaiting_permission" ? 1 : 0,
      };
      return describeLifecycle(this.store, member, live, now);
    });

    return {
      rooms: this.store.rooms(),
      members: members.map((member, index) => ({
        ...member,
        ...ownerState(responsibleOwner(member), members),
        ownerRevision: member.ownership?.revision ?? 0,
        ownerEvidence: member.ownership?.evidence ?? null,
        lastAcceptance: latest.get(member.id) ?? member.lastAcceptance ?? null,
        lastTurnId: member.lastTurnId ?? null,
        decisionBy: member.decisionBy ?? undefined,
        decisionScope: member.decisionScope ?? null,
        liveActivity: this.watcher?.liveActivity(member.id),
        lifecycle: lifecycles[index],
      })),
      obligations: this.obligations
        .list(undefined, { readOnly: options?.readOnly })
        .map((o) => ({ ...o, ...ownerState(o.ownerId, members) })),
      watcherHealth: { ...this.watcherHealth, daemon: this.daemon },
      lifecycleSummary: summarizeLifecycle(lifecycles),
    };
  }

  async disposition(
    id: string,
    decision: "accepted" | "rejected" | "closed",
    candidate: string,
    evidence: string,
    claim: unknown,
    actorId: string | null | undefined,
    paseo?: PaseoApi,
    integrationPlan?: unknown,
    analysisRoot?: string,
    options: {
      rework?: string;
      park?: boolean;
      checkout?: string;
      dryRun?: boolean;
      overrideRadar?: string;
    } = {},
  ) {
    if (actorId === undefined)
      throw new Error(
        `This Alliance CLI is older than 0.1.16 and does not identify who is deciding. Run the same command with: ${(await this.cliCommand()).command}`,
      );
    const member = this.store.member(id);
    if (!member) throw new Error("Unknown Alliance member");
    authorizeDecision(this.store, id, actorId);
    if (decision === "closed") {
      if (member.decision === "accepted")
        throw new Error("This member's work was accepted; archive it instead of closing it out");
      if (claim !== undefined || integrationPlan !== undefined || analysisRoot)
        throw new Error("A close-out carries a reason only, no evidence or product claim");
    }
    if (options.dryRun && decision !== "accepted") throw new Error("--dry-run applies to accept only");
    if (options.rework && decision !== "rejected")
      throw new Error("Rework is sent with a rejection (reject --rework)");
    if (options.park && decision !== "rejected") throw new Error("--park applies to reject only");
    if (options.park && options.rework) throw new Error("Choose --rework TEXT or --park, not both");
    if (options.overrideRadar !== undefined && decision !== "accepted")
      throw new Error("--override-radar applies to accept only");
    if (options.checkout && (decision !== "accepted" || analysisRoot))
      throw new Error("--checkout applies to accept of a checkout report, not to --analysis-root");
    if (options.checkout && !isAbsolute(options.checkout)) throw new Error("--checkout must be absolute");

    const turn = member.lastTurnId ?? null;
    const generation = member.turnStartedAt ?? null;
    const midTurn = async () => {
      if (!paseo) return false;
      const live = await paseo.agents
        .ref(id)
        .refresh()
        .catch(() => {
          throw new Error("Agent state unknown; retry the decision");
        });
      const running = live ? ["running", "starting", "initializing"].includes(live.agent.status) : false;
      const current = this.store.member(id);
      return (
        running || (current?.lastTurnId ?? null) !== turn || (current?.turnStartedAt ?? null) !== generation
      );
    };

    const room = this.store.room(member.roomId);
    const registeredCwd = member.cwd ?? room.cwd;
    const checkout = options.checkout ?? registeredCwd;
    const checkoutTop = async (dir: string) =>
      (await gitCheckoutIdentity(dir))?.toplevel ?? (await realpath(dir).catch(() => dir));
    const [roomTop, memberTop] = await Promise.all([checkoutTop(room.cwd), checkoutTop(registeredCwd)]);
    const allowSameRepoWorktree = !options.checkout && memberTop === roomTop;
    const allowedInputRoots = [room.artifacts];

    if (decision !== "accepted") {
      if (await midTurn()) throw new Error("Agent is mid-turn; decide after it hands back");
      if (analysisRoot)
        throw new Error("Analysis root is for technical analysis acceptance only, never product acceptance");
      if (claim !== undefined)
        throw new Error(
          "Product acceptance requires candidate-bound runtime evidence; test/analysis PASS is technical only",
        );
      if (integrationPlan !== undefined) throw new Error("Integration proof requires product acceptance");
    }

    let report: z.infer<typeof Evidence> | null = null;
    let product: z.infer<typeof ProductAcceptance> | undefined;
    let integration: Awaited<ReturnType<typeof evaluateIntegrationProof>>["proof"];
    let verificationArtifact: { path: string; digest: string } | undefined;
    let contributors: ReturnType<typeof acceptedContributors> = [];
    let contributorsStamp = "";
    let radarWarnings: string[] = [];
    let radarOverrideDraft: Omit<RadarOverrideRecord, "at"> | undefined;
    let unusedOverrideNotice: string | undefined;

    if (decision === "accepted") {
      const blockers: string[] = [];
      try {
        if (await midTurn()) blockers.push("Agent is mid-turn; decide after it hands back");
      } catch (err) {
        blockers.push(err instanceof Error ? err.message : String(err));
      }
      if (analysisRoot && (claim !== undefined || integrationPlan !== undefined))
        blockers.push("Analysis root is for technical analysis acceptance only, never product acceptance");

      let fallbackReport: z.infer<typeof Evidence> | null = null;
      try {
        report = analysisRoot
          ? await validateAnalysisEvidence(
              evidence,
              analysisRoot,
              this.store.rooms().map((r) => r.artifacts),
              candidate,
            )
          : await validateEvidence(evidence, checkout, candidate, {
              allowSameRepoWorktree,
              allowedInputRoots,
            });
      } catch (err) {
        blockers.push(err instanceof Error ? err.message : String(err));
        if (!analysisRoot && isAbsolute(evidence)) {
          try {
            await noLinks(evidence);
            fallbackReport = Evidence.parse(JSON.parse(await readFile(evidence, "utf8")));
          } catch {
            /* Error already collected above. */
          }
        }
      }

      const reportForChecks = report ?? fallbackReport;
      if (
        reportForChecks &&
        !analysisRoot &&
        !options.checkout &&
        reportForChecks.candidate.cwd !== memberTop
      ) {
        const allowedVerifiers = new Set(
          [id, actorId, member.parentId, responsibleOwner(member)].filter(Boolean),
        );
        if (reportForChecks.agentId && !allowedVerifiers.has(reportForChecks.agentId)) {
          blockers.push(
            `Verification report was recorded by another agent (${reportForChecks.agentId}); rerun verify as ${id} (or its owner) or pass accept --checkout ${reportForChecks.candidate.cwd} explicitly`,
          );
        }
        for (const other of this.store.members()) {
          if (other.id === id || other.archivedAt || !other.cwd) continue;
          if (other.role !== "lead" && other.role !== "peer") continue;
          if (other.decision === "accepted" || other.decision === "closed") continue;
          if (other.id === member.parentId && other.role === "lead" && member.role === "peer") continue;
          const otherTop = await checkoutTop(other.cwd);
          if (otherTop !== roomTop && otherTop === reportForChecks.candidate.cwd) {
            blockers.push(
              `Verification report belongs to another member's checkout (${other.id}: ${reportForChecks.candidate.cwd}); verify ${id}'s own checkout or pass accept --checkout ${reportForChecks.candidate.cwd} explicitly`,
            );
          }
        }
      }

      if (claim !== undefined) {
        try {
          product = ProductAcceptance.parse(claim);
        } catch (err) {
          blockers.push(err instanceof Error ? err.message : String(err));
        }
      }
      if (product && reportForChecks && reportForChecks.kind !== "runtime")
        blockers.push(
          "Product acceptance requires candidate-bound runtime evidence; test/analysis PASS is technical only",
        );
      if (integrationPlan !== undefined && claim === undefined)
        blockers.push("Integration proof requires product acceptance");

      if (product) {
        contributors = acceptedContributors(this.store, id);
        contributorsStamp = integrationStamp(contributors);
        if (reportForChecks) {
          const evaluated = await evaluateIntegrationProof({
            report: reportForChecks,
            contributors,
            plan: integrationPlan,
            allowedInputRoots,
            allowStaleCandidate: report === null,
            reportPath: evidence,
          });
          integration = evaluated.proof;
          blockers.push(...evaluated.blockers);
        }
        if (report) {
          const verificationBytes = await readFile(evidence);
          if (
            JSON.stringify(Evidence.parse(JSON.parse(verificationBytes.toString()))) !==
            JSON.stringify(report)
          )
            blockers.push("Runtime verification report changed during product review; rerun verify");
          else
            verificationArtifact = {
              path: evidence,
              digest: createHash("sha256").update(verificationBytes).digest("hex"),
            };
        }
      }

      if (this.radar && (options.dryRun || blockers.length === 0)) {
        const gate = await this.radar
          .evaluateAcceptGate({
            agentId: id,
            checkout,
            candidate,
            paseo: paseo ?? this.pluginApi ?? this.sweepClient ?? null,
            dryRun: Boolean(options.dryRun),
          })
          .catch(() => null);
        radarWarnings = gate?.warnings ?? [];
        if (options.overrideRadar !== undefined) {
          const checked = validateRadarOverrideJustification(options.overrideRadar);
          if (!checked.ok) {
            blockers.push(checked.error);
          } else if (gate && gate.criticalBlockers.length > 0) {
            try {
              const actorRole = authorizeRadarOverride(this.store, id, actorId, gate.criticalRuleIds);
              radarOverrideDraft = {
                actorId,
                actorRole,
                overriddenRuleIds: gate.criticalRuleIds,
                justification: checked.justification,
                candidateSha: gate.headSha ?? report?.candidate?.head ?? candidate,
              };
              radarWarnings = [
                ...gate.criticalBlockers.map((b) => b.replace("[Radar HARD BLOCK", "[Radar OVERRIDDEN")),
                ...radarWarnings,
              ];
            } catch (err) {
              blockers.push(err instanceof Error ? err.message : String(err));
            }
          } else {
            unusedOverrideNotice =
              "No critical Radar hard blockers were active; --override-radar was unused.";
          }
        } else if (gate && gate.criticalBlockers.length > 0) {
          blockers.push(...gate.criticalBlockers);
        }
      }
      const uniqueBlockers = [...new Set(blockers)];
      if (options.dryRun) {
        return {
          saved: false as const,
          dryRun: true as const,
          ok: uniqueBlockers.length === 0,
          blockers: uniqueBlockers,
          ...(radarWarnings.length ? { radarWarnings } : {}),
        };
      }
      if (uniqueBlockers.length > 0) {
        throw new Error(
          uniqueBlockers.length === 1
            ? uniqueBlockers[0]
            : `Acceptance refused with ${uniqueBlockers.length} blockers:\n- ${uniqueBlockers.join("\n- ")}`,
        );
      }
    }

    const path = join(room.artifacts, "dispositions", `${randomUUID()}.json`);
    await noLinks(path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    if (product && report) {
      await validateEvidence(evidence, checkout, candidate, { allowSameRepoWorktree, allowedInputRoots });
      if (integration)
        await validateIntegrationProof(integration, report, { allowedInputRoots, reportPath: evidence });
    }
    if (await midTurn()) throw new Error("Agent started a new turn; review it before deciding");
    const decisionActor = await captureDecisionActor(this.store, actorId, paseo);
    if (product && report && verificationArtifact)
      validateIntegrationCurrentSync(
        report,
        integration,
        [verificationArtifact],
        this.manifest.root,
        allowedInputRoots,
      );
    authorizeDecision(this.store, id, actorId);
    if (radarOverrideDraft) {
      authorizeRadarOverride(this.store, id, actorId, radarOverrideDraft.overriddenRuleIds);
    }
    if (product && integrationStamp(acceptedContributors(this.store, id)) !== contributorsStamp)
      throw new Error("Accepted contributions changed during product review; verify and accept again");

    const at = new Date().toISOString();
    const radarOverride: RadarOverrideRecord | undefined = radarOverrideDraft
      ? { ...radarOverrideDraft, at }
      : undefined;
    const record = `${JSON.stringify(
      {
        agentId: id,
        decision,
        decidedBy: actorId,
        decisionActor,
        turnId: turn,
        turnStartedAt: generation,
        candidate,
        evidence,
        analysisRoot,
        ...(report && (options.checkout || report.candidate.cwd !== registeredCwd)
          ? { checkout: report.candidate.cwd, registeredCwd }
          : {}),
        verification: report,
        verificationArtifact,
        product,
        integration,
        ...(radarOverride ? { radarOverride } : {}),
        at,
      },
      null,
      2,
    )}\n`;
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, record, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);

    const nextReworkCount =
      decision === "rejected" ? (member.reworkCount ?? 0) + 1 : (member.reworkCount ?? 0);

    const committedAcceptance = Acceptance.parse({
      decision,
      kind: report?.kind ?? null,
      candidate,
      target: report?.target ?? null,
      at,
      evidence: path,
      ...(product ? { product } : {}),
      decisionActor,
      decidedBy: actorId,
      ...(radarOverride ? { radarOverride } : {}),
    });

    this.store.updateMember(id, {
      decision,
      decisionEvidence: path,
      decisionBy: actorId,
      decisionAt: at,
      decisionTurnId: turn,
      reworkCount: nextReworkCount,
      humanEscalation: undefined,
      quiescentReminder: undefined,
      decisionScope: decision === "accepted" ? (product ? "product" : "technical") : undefined,
      decisionParked: decision === "rejected" && options.park ? true : undefined,
      decisionIntegration: product
        ? {
            contributorsStamp,
            contributors,
            dispositionDigest: createHash("sha256").update(record).digest("hex"),
          }
        : undefined,
      lastAcceptance: committedAcceptance,
      ...(radarOverride ? { radarOverride } : {}),
    });

    if (radarOverride && this.radar) {
      await this.radar.recordOverride({
        roomId: room.id,
        targetAgentId: id,
        actorId: radarOverride.actorId,
        actorRole: radarOverride.actorRole,
        candidateSha: radarOverride.candidateSha,
        overriddenRuleIds: radarOverride.overriddenRuleIds,
        justification: radarOverride.justification,
      });
    }

    if (decision === "rejected" && nextReworkCount >= 3) {
      enqueueObserverAnomaly(
        this.store,
        member,
        {
          kind: "rework",
          topic: `rework:${id}:${nextReworkCount}`,
          what: `${member.role} ${id} reached ${nextReworkCount} rejection/rework rounds; inspect primary records for root-mechanism drift.`,
        },
        Date.now(),
      );
    }

    let delivered: { sent: boolean; error?: string } | undefined;
    if (decision === "rejected" && options.rework) {
      try {
        if (!paseo) throw new Error("No native connection to send the rework");
        await this.tell(
          id,
          `${actorId ?? "Owner"} rejected your handback.\nReason: ${evidence}\nRework requested: ${options.rework}`,
          { interrupt: false },
          paseo,
        );
        delivered = { sent: true };
      } catch (error) {
        delivered = { sent: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    if (
      (decision === "accepted" || decision === "closed") &&
      !this.store.readOnly &&
      (member.archivedAt || member.handbackPhase === "archived")
    ) {
      const api = paseo ?? this.pluginApi ?? this.sweepClient;
      if (api) {
        await archiveEmptyEphemeralWorkspace({
          allianceHome: this.home,
          readOnly: Boolean(this.store.readOnly),
          store: this.store,
          paseo: api,
          agentId: id,
          workspaceId: member.workspaceId ?? null,
          cwd: member.cwd ?? null,
          roomId: member.roomId,
          inFlight: this.workspaceArchiveInFlight,
        });
      }
    }

    const rejectionWarning =
      decision === "rejected" && !options.rework && !options.park
        ? `Rejection recorded without --rework: ${id} was NOT woken and stays idle until you pass --rework TEXT, run alliance-work tell, or close the lane.`
        : undefined;
    const radarWarning =
      decision === "accepted" && radarWarnings.length > 0
        ? `Radar accept gate surfaced ${radarWarnings.length} notice(s): ${radarWarnings.slice(0, 3).join(" | ")}`
        : undefined;
    const warning =
      [rejectionWarning, radarWarning, unusedOverrideNotice].filter(Boolean).join("\n") || undefined;

    return {
      saved: true as const,
      decisionActor,
      decidedBy: actorId,
      ...(delivered ? { rework: delivered } : {}),
      ...(warning ? { warning } : {}),
      ...(radarWarnings.length ? { radarWarnings } : {}),
      ...(radarOverride ? { radarOverride } : {}),
    };
  }

  async observerConfigState(): Promise<ObserverConfigStateRecord> {
    const loaded = await readObserverConfig(this.home);
    const resolvedSystem2 = await resolveSystem2DisplayRoute(
      this.home,
      this.manifest.root,
      this.manifest,
      loaded.config.system2,
    ).catch(() => null);
    return readObserverConfigState(this.home, { resolvedSystem2 });
  }

  async saveObserverConfig(input: ObserverConfigSaveInputRecord): Promise<ObserverConfigStateRecord> {
    const saved = await saveObserverConfig(this.home, input, {
      readOnly: Boolean(this.store.readOnly),
    });
    const resolvedSystem2 = await resolveSystem2DisplayRoute(
      this.home,
      this.manifest.root,
      this.manifest,
      saved.system2,
    ).catch(() => null);
    return {
      ...saved,
      resolvedSystem2,
    };
  }

  async testObserverEndpoint(
    input: ObserverConfigTestInputRecord,
    requireGrant: (grant: string | undefined) => Promise<void>,
  ): Promise<ObserverConfigTestOutputRecord> {
    const saved = await readObserverRuntimeCredentials(this.home);
    const hasUnsavedKey = Boolean(input.apiKey && input.apiKey.trim().length > 0);
    const trimmedEndpoint = input.endpoint?.trim();
    const hasUnsavedEndpoint =
      trimmedEndpoint !== undefined &&
      trimmedEndpoint.length > 0 &&
      trimmedEndpoint !== saved.config.system1.endpoint.trim();

    if (hasUnsavedKey || hasUnsavedEndpoint) {
      await requireGrant(input.grant);
    }

    const endpoint = trimmedEndpoint || saved.config.system1.endpoint;
    const adapter = input.adapter ?? saved.config.system1.adapter;
    const model = input.model?.trim() || saved.config.system1.model;
    const timeoutMs = input.timeoutMs ?? saved.config.system1.timeoutMs;
    const apiKey = hasUnsavedKey ? (input.apiKey?.trim() ?? null) : saved.apiKey;

    return testDecisionEndpoint({
      adapter,
      endpoint,
      model,
      apiKey,
      timeoutMs,
      fetchFn: this.pendingDecisionFetch ?? undefined,
    });
  }

  async runObserverScan(
    input: ObserverScanRunInputRecord,
    paseo?: PaseoApi,
  ): Promise<ObserverScanRunOutputRecord> {
    const api = paseo ?? this.pluginApi ?? this.sweepClient;
    const isBusy = async (): Promise<boolean> => {
      const activeWorkers = this.store
        .members()
        .some((m) => !m.archivedAt && isWorkerRole(m.role) && m.activeTurnStartedAt != null);
      if (activeWorkers) return true;
      if (!api) return false;
      try {
        const listed = await api.agents.list();
        return listed.entries.some(
          ({ agent }) =>
            !agent.archivedAt &&
            Boolean(allianceProvider(agent.provider)) &&
            (agent.status === "running" || Boolean(agent.activeTurn)),
        );
      } catch {
        return false;
      }
    };

    return runObserverSweep({
      home: this.home,
      root: this.manifest.root,
      manifest: this.manifest,
      input,
      isBusy,
      readOnly: Boolean(this.store.readOnly),
      fetchFn: this.pendingDecisionFetch ?? undefined,
      system2Runner: this.pendingSystem2Runner,
    });
  }

  async close() {
    this.closing = true;
    clearTimeout(this.sweepTimer);
    await this.watcher?.stop();
    await this.sweepRound;
    await this.radar?.close();
    await this.sweepClient?.close();
    this.store?.close();
  }
}
