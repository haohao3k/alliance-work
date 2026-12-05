import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerAccountAdmin } from "./server/account-admin";
import { limitsFromMembers } from "./server/account-pools";
import {
  claudeAccountsState,
  projectClaudeAccountState,
  selectClaudeAccount,
  selectProjectClaudeAccount,
} from "./server/claude-accounts.mjs";
import { claudeQuota } from "./server/claude-usage";
import { createClaudeUsageSource } from "./server/claude-usage-source";
import { directorySuggestions } from "./server/directories";
import { composeInstruction, effortFloorNotice } from "./server/instructions";
import { nativeChildRefusal } from "./server/native-gate";
import { openAccount } from "./server/open-accounts";
import { memberCreationRefusal, scratchCwdRefusal, singletonCreationRefusal } from "./server/role-gate";
import { AllianceRuntime, allianceProvider } from "./server/runtime";
import { scratchEnvironment } from "./server/scratch.mjs";
import { projectSkillSettings, saveProjectSkills } from "./server/skill-settings.mjs";
import {
  claudeAccountsRead,
  claudeAccountsSelect,
  claudeAccountsSwitchNow,
  claudeQuotaRead,
  projectClaudeAccountRead,
  projectClaudeAccountSelect,
} from "./shared/claude-account-contracts";
import {
  directoryList,
  memberAcceptCheck,
  memberDisposition,
  memberHandback,
  memberLaunch,
  memberOwner,
  memberResume,
  memberTell,
  profileStatus,
  roomCreate,
  roomList,
  roomModelPolicy,
  roomName,
  settings,
} from "./shared/contracts";
import { allowedModel, isBelowEffortFloor, refusedModel } from "./shared/model-rules.mjs";
import { agentTitle } from "./shared/naming";
import {
  obligationAction,
  obligationAdd,
  obligationHistory,
  obligationList,
  obligationMilestone,
} from "./shared/obligations";
import {
  observerConfigRead,
  observerConfigSave,
  observerConfigTest,
  observerScanRun,
} from "./shared/observer-contracts";
import { radarEventsRead } from "./shared/radar-contracts";
import { memberMode } from "./shared/role-tools.mjs";
import { routingRead, routingReset, routingResolve, routingSave } from "./shared/routing-contracts";
import { skillsRead, skillsSave } from "./shared/skill-contracts";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource(createClaudeUsageSource());
  const configuration = server.registerSettings(settings);
  let runtime: Promise<AllianceRuntime> | undefined;
  const get = async (paseo?: PaseoApi) => {
    if (!runtime) {
      runtime = (async () => {
        const state = await configuration.read();
        if (state.status !== "ready") throw new Error(state.error);
        if (!state.values.home) throw new Error("Set the Alliance home before starting Alliance Work");
        const created = new AllianceRuntime(state.values.home);
        try {
          await created.ready();
          created.startWatcher();
          return created;
        } catch (error) {
          await created.close();
          runtime = undefined;
          throw error;
        }
      })().catch((error) => {
        runtime = undefined;
        throw error;
      });
    }
    const instance = await runtime;
    if (paseo) instance.setPluginApi(paseo);
    return instance;
  };

  const unsubscribe = configuration.subscribe(() => {
    void get().catch(() => undefined);
  });
  void get().catch(() => undefined);

  const admin = registerAccountAdmin(server, {
    home: async () => (await get()).home,
    limits: async () => limitsFromMembers((await get()).store.members(), Date.now()),
    log: (line) => console.info(`[alliance-work] ${line}`),
  });

  // Multi-account pool & Claude account RPCs
  server.handle(claudeAccountsRead, async () => {
    const instance = await get();
    return {
      ...(await claudeAccountsState(instance.home)),
      sessions: await instance.claudeAccountSessions(),
    };
  });
  let quotaRequest: ReturnType<typeof claudeQuota> | undefined;
  let quotaAt = 0;
  server.handle(claudeQuotaRead, async () => {
    if (!quotaRequest || Date.now() - quotaAt > 60_000) {
      quotaAt = Date.now();
      quotaRequest = claudeQuota().catch((error) => {
        quotaRequest = undefined;
        throw error;
      });
    }
    return quotaRequest;
  });
  server.handle(claudeAccountsSelect, async ({ role, account, revision, grant }) => {
    await admin.requireGrant(grant);
    return selectClaudeAccount((await get()).home, role, account, revision);
  });
  server.handle(projectClaudeAccountRead, async ({ roomId }) => {
    const instance = await get();
    return projectClaudeAccountState(instance.home, instance.store.room(roomId).id);
  });
  server.handle(projectClaudeAccountSelect, async ({ roomId, account, revision, grant }) => {
    await admin.requireGrant(grant);
    const instance = await get();
    return selectProjectClaudeAccount(instance.home, instance.store.room(roomId).id, account, revision);
  });
  server.handle(claudeAccountsSwitchNow, async ({ agentId, selected, grant }) => {
    await admin.requireGrant(grant);
    return (await get()).switchClaudeNow(agentId, selected);
  });

  // Project skills (.alliance/skills.json)
  server.handle(skillsRead, async ({ cwd }) => projectSkillSettings(cwd));
  server.handle(skillsSave, async ({ cwd, selected, revision, disabledBundled }) =>
    saveProjectSkills(cwd, selected, revision, disabledBundled),
  );

  // Obligations
  server.handle(obligationList, async (filter) => (await get()).obligations.list(filter));
  server.handle(obligationMilestone, async ({ roomId, milestone }) => {
    const obs = (await get()).obligations;
    if (milestone === undefined) return { roomId: roomId ?? null, milestone: obs.activeMilestone(roomId) };
    return obs.setActiveMilestone(milestone, roomId);
  });
  server.handle(obligationHistory, async ({ key }) => (await get()).store.obligationHistory(key));
  server.handle(obligationAdd, async (input, { paseo }) => (await get(paseo)).obligations.add(input, paseo));
  server.handle(obligationAction, async (input, { paseo }) =>
    (await get(paseo)).obligations.action(input, paseo),
  );

  // Coordination: tell, handback, rooms, members, acceptance (zero LLM timer polling)
  server.handle(memberTell, async (input, { paseo }) =>
    (await get(paseo)).tell(
      input.agentId,
      input.message,
      { interrupt: input.interrupt, actorId: input.actorId, caller: input.caller },
      paseo,
    ),
  );
  server.handle(memberHandback, async (input, { paseo }) =>
    (await get(paseo)).handback(input.agentId, input.phase, input.reason, input.actorId, paseo),
  );
  server.handle(
    radarEventsRead,
    async ({ roomId, agentId, severity, ruleId, gate, includeOverrides, limit }) =>
      (await get()).radar.readLedger(roomId, {
        agentId,
        severity,
        ruleId,
        gate,
        includeOverrides,
        limit,
      }),
  );
  server.handle(observerConfigRead, async () => (await get()).observerConfigState());
  server.handle(observerConfigSave, async (input) => {
    await admin.requireGrant(input.grant);
    return (await get()).saveObserverConfig(input);
  });
  server.handle(observerConfigTest, async (input) =>
    (await get()).testObserverEndpoint(input, admin.requireGrant),
  );
  server.handle(observerScanRun, async (input, { paseo }) =>
    (await get(paseo)).runObserverScan(input, paseo),
  );
  server.handle(memberOwner, async (input, { paseo }) =>
    (await get(paseo)).changeMemberOwner(input.agentId, input.ownerId, input.revision, input.evidence, paseo),
  );
  server.handle(profileStatus, async () => (await get()).profiles());
  server.handle(roomList, async (input, { paseo }) =>
    (await get(paseo)).list(paseo, { readOnly: input?.readOnly }),
  );
  server.handle(roomCreate, async (input, { paseo }) => (await get(paseo)).createRoom(input, paseo));
  server.handle(roomName, async (input, { paseo }) => (await get(paseo)).nameRoom(input, paseo));
  server.handle(roomModelPolicy, async () => ({ saved: (await get()).store.legacyModelPolicies() }));
  server.handle(routingRead, async ({ refresh }, { paseo }) =>
    (await get(paseo)).routingState(paseo, { forceRefresh: Boolean(refresh) }),
  );
  server.handle(routingSave, async ({ config, revision }, { paseo }) =>
    (await get(paseo)).saveRouting(config, revision, paseo),
  );
  server.handle(routingReset, async ({ revision }, { paseo }) =>
    (await get(paseo)).resetRouting(revision, paseo),
  );
  server.handle(routingResolve, async ({ tier, role, refresh }, { paseo }) =>
    (await get(paseo)).resolveRoute(tier, role, paseo, Boolean(refresh)),
  );
  server.handle(directoryList, async ({ query }, { paseo }) => {
    await get(paseo).catch(() => undefined);
    const workspaces = await paseo.workspaces.list();
    return directorySuggestions(
      query,
      workspaces.entries.map((workspace) => workspace.workspaceDirectory),
    );
  });
  server.handle(memberLaunch, async (input, { paseo }) => (await get(paseo)).launch(input, paseo));
  server.handle(memberResume, async (input, { paseo }) =>
    (await get(paseo)).resume(input.agentId, input.prompt, paseo),
  );
  server.handle(memberDisposition, async (input, { paseo }) => {
    const res = await (await get(paseo)).disposition(
      input.agentId,
      input.decision,
      input.candidate,
      input.evidence,
      input.product,
      input.actorId,
      paseo,
      input.integration,
      input.analysisRoot,
      {
        rework: input.rework,
        park: input.park,
        checkout: input.checkout,
        overrideRadar: input.overrideRadar,
      },
    );
    if (!res.saved) throw new Error("members.disposition expected a committed decision");
    return res;
  });
  server.handle(memberAcceptCheck, async (input, { paseo }) => {
    const res = await (await get(paseo)).disposition(
      input.agentId,
      "accepted",
      input.candidate,
      input.evidence,
      input.product,
      input.actorId,
      paseo,
      input.integration,
      input.analysisRoot,
      { checkout: input.checkout, dryRun: true, overrideRadar: input.overrideRadar },
    );
    if (res.saved || !res.dryRun) throw new Error("members.accept_check must never commit a decision");
    return {
      saved: false as const,
      dryRun: true as const,
      ok: Boolean(res.ok),
      blockers: res.blockers ?? [],
      ...(res.radarWarnings?.length ? { radarWarnings: res.radarWarnings } : {}),
    };
  });

  // Paseo lifecycle hooks
  server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    const member = allianceProvider(request.config.provider);
    if (!member) return;
    const instance = await get(paseo);
    const singletonRefusal = await singletonCreationRefusal(
      { provider: request.config.provider, cwd: request.config.cwd },
      paseo,
      instance,
    );
    if (singletonRefusal) throw new Error(singletonRefusal);
    const scratchRefusal = await scratchCwdRefusal(
      { provider: request.config.provider, cwd: request.config.cwd, env: request.env },
      paseo,
      instance,
    );
    if (scratchRefusal) throw new Error(scratchRefusal);
    const instruction = await instance.instruction(request.config.provider, request.config.cwd, paseo);
    const room = await instance.roomFor(request.config.cwd);
    const selected = await instance.selectModel(
      room.id,
      request.config.provider,
      paseo,
      request.config.model,
      request.config.thinkingOptionId,
    );
    const effortNote =
      selected.thinkingOptionId && isBelowEffortFloor(member.role, selected.thinkingOptionId)
        ? `\n\n# Effort floor warning\n${effortFloorNotice(member.role, selected.model ?? request.config.provider, selected.thinkingOptionId)}`
        : "";
    return {
      ...request,
      config: {
        ...request.config,
        title: agentTitle(
          room.title,
          member.role,
          request.config.title ?? "",
          instance.store.rooms().map((entry) => entry.title),
        ),
        ...selected,
        modeId: memberMode(member.harness, member.role, request.config.modeId),
        mcpServers: await instance.sessionMcpServers(request.config.provider, request.config.cwd),
        systemPrompt: composeInstruction(`${instruction}${effortNote}`, request.config.systemPrompt),
      },
    };
  });

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const refusal = await nativeChildRefusal(request, paseo);
    if (refusal) throw new Error(refusal);
    const memberRefusal = await memberCreationRefusal(request, paseo, get);
    if (memberRefusal) throw new Error(memberRefusal);
    if (!allianceProvider(request.provider)) return;
    const instance = await get(paseo);
    const profile = await instance.profile(request.provider);
    const existingMember = instance.store.member(request.agentId);
    const room = await instance.ensureRoom(request.cwd, paseo, request.workspaceId).catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && existingMember)
        return instance.store.room(existingMember.roomId);
      throw error;
    });
    const harness = profile.harness;
    const live = (await paseo.agents.ref(request.agentId).refresh())?.agent;
    if (harness === "agy" && request.purpose !== "history" && live?.model && !allowedModel("agy", live.model))
      throw new Error(refusedModel(live.model));
    const account =
      harness === "claude" || harness === "codex"
        ? await openAccount(
            {
              home: instance.home,
              store: instance.store,
              choose: instance.choose,
              eligible: instance.eligible,
              configured: instance.configured,
              explicitBinding: instance.explicitBinding,
            },
            {
              agentId: request.agentId,
              harness,
              role: profile.role,
              roomId: existingMember?.roomId ?? room.id,
              model: live?.model ?? undefined,
              reason: request.reason,
              purpose: request.purpose,
            },
          )
        : null;
    if (request.purpose !== "history" && (existingMember || request.workspaceId != null)) {
      await instance.bind({
        id: request.agentId,
        workspaceId: request.workspaceId,
        parentAgentId: null,
        provider: request.provider,
        cwd: request.cwd,
        title: null,
      });
      account?.commit();
      if (account?.switched) instance.accountSwitched(request.agentId, account.switched);
    }
    const member = instance.store.member(request.agentId);
    const recovery = member ? await instance.recoveryContext(request.agentId) : "";
    const selectedModel = profile.harness === "claude" ? live?.model : undefined;
    return {
      ...request,
      env: {
        ...request.env,
        ALLIANCE_SESSION_MODEL: selectedModel ?? "",
        ALLIANCE_CLAUDE_ROOM: profile.harness === "claude" ? (member?.roomId ?? room.id) : "",
        ALLIANCE_BOUND_ROOM: room.id,
        ALLIANCE_WORKSPACE_CWD: request.cwd,
        ALLIANCE_OPEN_PURPOSE: request.purpose,
        ...scratchEnvironment(instance.home, member?.roomId ?? room.id, request.agentId),
        ...account?.env,
        ALLIANCE_ACCOUNT_NOTICE: account?.switched?.text ?? "",
        ALLIANCE_WORK_HOME: instance.home,
        ALLIANCE_REPORTS_DIR: instance.reportsDir,
        ALLIANCE_ROLE: profile.role,
        ALLIANCE_ARTIFACTS: room.artifacts,
        ALLIANCE_ASSIGNMENT: member?.assignment ?? "",
        ALLIANCE_CONTEXT: recovery,
        ...(profile.harness === "devin"
          ? {
              ALLIANCE_DEVIN_CONTEXT: await instance.devinContext(
                request.agentId,
                room,
                request.cwd,
                profile,
                paseo,
              ),
            }
          : {}),
        ...(profile.harness === "agy"
          ? {
              ALLIANCE_AGY_CONTEXT: await instance.agyContext(
                request.agentId,
                room,
                request.cwd,
                profile,
                paseo,
              ),
            }
          : {}),
        CODEX_HOME: profile.harness === "codex" ? profile.home : `${profile.osHome}/.codex`,
        CLAUDE_CONFIG_DIR: profile.harness === "claude" ? profile.home : `${profile.osHome}/.claude`,
        PI_CODING_AGENT_DIR: profile.harness === "pi" ? profile.home : `${profile.osHome}/.pi`,
      },
    };
  });

  server.addHook("agent.create.after", async ({ agent }, ctx) => {
    if (allianceProvider(agent.provider)) {
      await (await get(ctx?.paseo)).bind(agent);
    }
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    if (allianceProvider(agent.provider)) {
      await (await get(paseo)).startTurn(agent, turnId, paseo);
    }
  });

  server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (allianceProvider(event.agent.provider)) {
      await (await get(paseo)).endTurn(event.agent, event.turnId, event.outcome, paseo);
    }
  });

  server.addHook("agent.permission.before", async ({ agent, request }, ctx) => {
    if (allianceProvider(agent.provider)) {
      (await get(ctx?.paseo)).watcher.requestedPermission(agent.id, request.id);
    }
  });

  server.addHook("agent.permission.after", async ({ agent, requestId }, ctx) => {
    if (allianceProvider(agent.provider)) {
      (await get(ctx?.paseo)).watcher.resolvedPermission(agent.id, requestId);
    }
  });

  server.addHook("agent.archive.after", async ({ agent }, ctx) => {
    if (allianceProvider(agent.provider)) {
      await (await get(ctx?.paseo)).archived(agent.id, {
        workspaceId: agent.workspaceId,
        cwd: agent.cwd,
        paseo: ctx?.paseo,
      });
    }
  });

  return async () => {
    unsubscribe();
    await admin.close();
    if (runtime) await (await runtime.catch(() => undefined))?.close();
  };
}
