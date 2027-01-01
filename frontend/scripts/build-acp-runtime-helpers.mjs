import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";

const ROOT_BUILD_TOOLS = ["corepack", "corepack.cmd", "npm", "npm.cmd", "npx", "npx.cmd"];
const BIN_BUILD_TOOLS = ["corepack", "npm", "npx"];
const BUILD_ONLY_CONTENT = ["include", "lib", "node_modules", "share", "CHANGELOG.md", "README.md"];

export function runtimeSourceFiles() {
	return ["package.json", "package-lock.json"];
}

export function createWorkDirectory(outputRoot) {
	// Windows runners commonly keep the checkout on D: and the OS temp directory
	// on C:. Keep extraction beside its destination so the final rename remains
	// an atomic, same-filesystem operation on every platform.
	return mkdtempSync(join(outputRoot, ".node-download-"));
}

export function npmInvocation(
	args,
	{
		platform = process.platform,
		execPath = process.execPath,
		npmExecPath = process.env.npm_execpath,
		commandInterpreter = process.env.ComSpec,
	} = {},
) {
	// npm exposes the JavaScript entry point of the npm instance running this
	// package script. Invoking it with Node avoids the npm.cmd shell boundary on
	// Windows and keeps the nested install on the same npm version as the build.
	if (npmExecPath) {
		return { command: execPath, args: [npmExecPath, ...args] };
	}
	if (platform === "win32") {
		return {
			command: commandInterpreter || "cmd.exe",
			args: ["/d", "/s", "/c", "npm.cmd", ...args],
		};
	}
	return { command: "npm", args };
}

/**
 * Preserve Claude's API-retry backoff in the ACP session-failure extension.
 *
 * claude-agent-acp 0.70 publishes retry count and category, but drops the
 * SDK's retry_delay_ms before the event reaches ACP clients. AO patches the
 * pinned compiled adapter during packaging so the extension's ordinary
 * `details` field carries the missing timing. The narrow block match is a
 * deliberate upgrade tripwire: if upstream changes this code, packaging fails
 * instead of silently returning to an unobservable retry loop.
 */
export function patchClaudeRetryDetails(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	const caseStart = source.indexOf('case "api_retry": {');
	const caseEnd = source.indexOf('case "model_refusal_fallback":', caseStart);
	if (caseStart < 0 || caseEnd < 0) {
		throw new Error("claude-agent-acp no longer contains the expected api_retry block");
	}

	let block = source.slice(caseStart, caseEnd);
	if (block.includes("const retryDetails =")) return false;

	const publishMarker = "await publishSessionFailure";
	const publishAt = block.indexOf(publishMarker);
	const severityMarker = '                                    severity: "warning",';
	if (publishAt < 0 || !block.includes(severityMarker)) {
		throw new Error("claude-agent-acp api_retry block no longer matches AO's retry patch");
	}

	const retryDetailLines = [
		"const retryDelay = message.retry_delay_ms >= 1000",
		"                                    ? `${Number((message.retry_delay_ms / 1000).toFixed(1))}s`",
		"                                    : `${message.retry_delay_ms}ms`;",
		'                                const retryDetails = `${message.error_status === null ? "Connection error." : `API error ${message.error_status}.`} Trying again in ${retryDelay}.`;',
		"                                ",
	].join("\n");
	block = block.slice(0, publishAt) + retryDetailLines + block.slice(publishAt);
	block = block.replace(severityMarker, `${severityMarker}\n                                    details: retryDetails,`);

	writeFileSync(adapterPath, source.slice(0, caseStart) + block + source.slice(caseEnd));
	return true;
}

/**
 * claude-agent-acp 0.70 reports the last assistant message's token usage as
 * context occupancy. The SDK's getContextUsage returns its current retained
 * context estimate. Publish that snapshot after each result so AO's existing
 * usage_update projection receives the provider's own estimate.
 *
 * The snapshot can take a second or more on a large conversation, so it is
 * published after the result instead of before it: the turn settles at once
 * and the usage update follows.
 */
export function patchClaudeContextUsage(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	if (source.includes(CLAUDE_CONTEXT_USAGE_MARKER)) return false;
	const start = source.indexOf("// Send usage_update notification");
	const end = source.indexOf("if (session.cancelled) {", start);
	if (
		start < 0 ||
		end < 0 ||
		source.indexOf("// Send usage_update notification", start + 1) >= 0 ||
		collapseWhitespace(source.slice(start, end)) !== collapseWhitespace(CLAUDE_RESULT_USAGE_BLOCK)
	) {
		throw new Error("claude-agent-acp result usage block no longer matches AO's context patch");
	}
	writeFileSync(adapterPath, source.slice(0, start) + CLAUDE_CONTEXT_USAGE_BLOCK + source.slice(end));
	return true;
}

const CLAUDE_CONTEXT_USAGE_MARKER = "// AO: publish the SDK's context snapshot without holding the turn open.";

const CLAUDE_RESULT_USAGE_BLOCK = `// Send usage_update notification
if (lastAssistantTotalUsage !== null) {
    await sendUpdate({
        sessionId: params.sessionId,
        update: {
            sessionUpdate: "usage_update",
            used: lastAssistantTotalUsage,
            size: session.contextWindowSize,
            cost: {
                amount: message.total_cost_usd,
                currency: "USD",
            },
            ...(message.origin && {
                _meta: { "_claude/origin": message.origin },
            }),
        },
    });
}
`;

const CLAUDE_CONTEXT_USAGE_BLOCK = `${CLAUDE_CONTEXT_USAGE_MARKER}
                            if (lastAssistantTotalUsage !== null) {
                                const messageUsage = lastAssistantTotalUsage;
                                const resultModelId = session.models.currentModelId;
                                void (async () => {
                                    let used = messageUsage;
                                    let contextUsageTimer;
                                    try {
                                        const contextUsage = await Promise.race([
                                            session.query.getContextUsage(),
                                            new Promise((_, reject) => {
                                                contextUsageTimer = setTimeout(() => reject(new Error('Claude SDK context usage timed out')), 2000);
                                            }),
                                        ]);
                                        if (Number.isFinite(contextUsage.totalTokens) && contextUsage.totalTokens > 0 &&
                                            Number.isFinite(contextUsage.rawMaxTokens) && contextUsage.rawMaxTokens > 0) {
                                            used = contextUsage.totalTokens;
                                            // Only while the turn's usage is still current; a newer turn resets it.
                                            if (lastAssistantTotalUsage === messageUsage) {
                                                lastAssistantTotalUsage = used;
                                            }
                                            // A model switch since this result already seeded its own window.
                                            if (session.models.currentModelId === resultModelId) {
                                                session.contextWindowSize = contextUsage.rawMaxTokens;
                                                session.contextWindowAuthoritative = true;
                                            }
                                        }
                                    } catch (error) {
                                        this.logger.error('Failed to fetch Claude SDK context usage:', error);
                                    } finally {
                                        clearTimeout(contextUsageTimer);
                                    }
                                    try {
                                        await sendUpdate({
                                            sessionId: params.sessionId,
                                            update: {
                                                sessionUpdate: "usage_update",
                                                used,
                                                size: session.contextWindowSize,
                                                cost: {
                                                    amount: message.total_cost_usd,
                                                    currency: "USD",
                                                },
                                                ...(message.origin && {
                                                    _meta: { "_claude/origin": message.origin },
                                                }),
                                            },
                                        });
                                    } catch (error) {
                                        this.logger.error('Failed to publish Claude context usage:', error);
                                    }
                                })();
                            }
                            `;

function collapseWhitespace(text) {
	return text.replace(/\s+/g, " ").trim();
}

// Reuse the pinned bridge's native task registry. Ending its process loses the
// task monitor even when a background shell's process group survives. Claude
// Code also starts cycles on its own after an AO turn, for example to answer a
// finished task's notification. AO has no turn for those, and the finished
// task has already left the registry, so the SDK's last reported state is the
// only signal that the agent is still working. A query that never reports idle
// again keeps its host awake, which is the safe side.
//
// Session wake-ups (ScheduleWakeup, CronCreate, the loop skill) live only in the
// Claude Code process and are lost when it stops, yet they are no background
// task and no SDK state. The SDK lists them as `session_crons` on every Stop
// hook, so a Stop hook records the list when each turn ends and the check holds
// the session while one is pending. A one-shot wake-up is pending until its fire
// time has passed; a recurring one while the last list held it. Both are bounded,
// so a list that nothing refreshes cannot keep a session awake for ever.
export function patchClaudeHibernationCheck(adapterPath) {
	let source = readFileSync(adapterPath, "utf8");
	const method = '"_ao/session/can_hibernate"';
	if (source.includes(method)) return false;
	const marker = ".onRequest(GOAL_CONTROL_METHOD, { parse: parseGoalRequest }, (ctx) => agent.goal(ctx.params))";
	// task_updated and task_notification both drop a finished task.
	const ended = "session.liveBackgroundTasks.delete(message.task_id);";
	const stopHooks = /\.\.\.\(fileChangeAuditSupport\s*\?\s*\{\s*Stop:\s*\[\s*\.\.\.\(userProvidedOptions\?\.hooks\?\.Stop \|\| \[\]\),\s*\{ hooks: \[fileChangeAuditSupport\.stopHook\] \},\s*\],\s*\}\s*:\s*\{\}\),/;
	if (!source.includes(marker) || !source.includes("session.liveBackgroundTasks.set(message.task_id") ||
		!source.includes("session.lastSessionState = message.state;") || source.split(ended).length !== 3 ||
		!stopHooks.test(source)) {
		throw new Error("claude-agent-acp no longer matches AO's native-task hibernation check");
	}
	source = source.replaceAll(ended, `${ended} session.aoTaskEndedAt = Date.now();`);
	source = source.replace(stopHooks, () => `Stop: [
                    ...(userProvidedOptions?.hooks?.Stop || []),
                    ...(fileChangeAuditSupport ? [{ hooks: [fileChangeAuditSupport.stopHook] }] : []),
                    { hooks: [async (input) => {
                        const current = this.sessions[sessionId];
                        if (current) current.aoSessionCrons = { at: Date.now(), list: Array.isArray(input?.session_crons) ? input.session_crons : [] };
                        return {};
                    }] },
                ],`);
	const registration = `.onRequest(${method}, { parse: params => params }, (ctx) => {
            const id = ctx.params?.sessionId;
            const session = typeof id === "string" && Object.hasOwn(agent.sessions, id) ? agent.sessions[id] : undefined;
            if (!session || session.queryClosed || !(session.liveBackgroundTasks instanceof Map)) {
                throw RequestError.invalidParams(undefined, "Live Claude session unavailable.");
            }
            const sdkIdle = session.lastSessionState === undefined || session.lastSessionState === "idle";
            // The SDK reports the notification cycle as running 79 ms after the
            // task leaves the registry (measured on Claude Code 2.1.296).
            // ponytail: a fixed hold; a slower CLI needs a pending-cycle signal.
            const cyclePending = Date.now() - (session.aoTaskEndedAt ?? 0) < 10000;
            // A wake-up the session planned for itself (ScheduleWakeup, CronCreate,
            // the loop skill) dies with the process. One-shot: pending until its
            // fire time passed 10 minutes ago, read from "m h dom mon *"; an
            // unreadable time holds for a day. Recurring: pending for 8 days after
            // the list that held it, as Claude Code retires them within a week.
            const crons = session.aoSessionCrons;
            const now = Date.now();
            const wakeupPending = !!crons && crons.list.some(cron => {
                if (cron?.recurring) return now - crons.at < 8 * 86400000;
                const [minute, hour, day, month] = String(cron?.schedule ?? "").split(/\\s+/).map(Number);
                if ([minute, hour, day, month].some(field => !Number.isInteger(field))) return now - crons.at < 86400000;
                const recordedAt = new Date(crons.at);
                let fire = new Date(recordedAt.getFullYear(), month - 1, day, hour, minute);
                if (fire < recordedAt) fire = new Date(recordedAt.getFullYear() + 1, month - 1, day, hour, minute);
                return now < fire.getTime() + 600000 && now - crons.at < 8 * 86400000;
            });
            return { canHibernate: sdkIdle && !cyclePending && !wakeupPending && !Array.from(session.liveBackgroundTasks.values()).some(task => !task.endedPerLevel) };
        })
        `;
	writeFileSync(adapterPath, source.replace(marker, registration + marker));
	return true;
}

/**
 * Settle a prompt that Claude Code folded into a task-notification cycle.
 *
 * When a prompt arrives while Claude Code runs a cycle it started itself (for
 * example after a background command finished), the CLI adds the prompt to
 * that cycle. The cycle's single result keeps its task-notification origin, so
 * claude-agent-acp 0.70 treats it as autonomous and never answers the prompt:
 * the session stays "Working" until the user sends something else. The result
 * names the prompts it answered in user_message_uuid(s); route it through the
 * user lane when it names a pending, not held-open turn. Port of upstream
 * agentclientprotocol/claude-agent-acp#1233 for issue #1145.
 */
export function patchClaudeFoldedPromptSettlement(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	if (source.includes("// AO: a result naming a pending prompt answers it.")) return false;
	const original = "const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind);";
	const at = source.indexOf(original);
	if (at < 0 || source.indexOf(original, at + 1) >= 0 || !source.includes("const findUnsettledTurn = (uuid) =>")) {
		throw new Error("claude-agent-acp autonomous result classification no longer matches AO's folded-prompt patch");
	}
	const replacement = [
		"// AO: a result naming a pending prompt answers it.",
		"                        const answeredPromptUuids = Array.isArray(message.user_message_uuids)",
		"                            ? message.user_message_uuids",
		'                            : typeof message.user_message_uuid === "string" ? [message.user_message_uuid] : [];',
		"                        const answersPendingPrompt = answeredPromptUuids.some((uuid) => {",
		"                            const turn = findUnsettledTurn(uuid);",
		"                            return turn !== undefined && !isHeldOpen(turn);",
		"                        });",
		"                        const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind) && !answersPendingPrompt;",
	].join("\n");
	writeFileSync(adapterPath, source.slice(0, at) + replacement + source.slice(at + original.length));
	return true;
}

/**
 * Drop trailing-idle debt that can no longer be paid.
 *
 * claude-agent-acp 0.70 counts one owed `idle` per result and absorbs that many
 * idles before treating one as a turn-over signal. Claude Code 2.1.270+ emits a
 * single idle for a turn plus the task-notification cycle that follows it, so
 * one unit is never paid. The leftover then swallows the idle a steered turn
 * settles on, leaving that turn "Working" forever. A transition into `running`
 * proves every earlier idle was already emitted, so reset the debt there. Port
 * of the sweep upstream shipped in claude-agent-acp 0.79.
 */
export function patchClaudeStaleIdleDebt(adapterPath) {
	const source = readFileSync(adapterPath, "utf8");
	if (source.includes("// AO: drop idle debt that can no longer be paid.")) return false;
	const original = [
		'case "session_state_changed": {',
		"                                session.lastSessionState = message.state;",
		'                                if (message.state === "idle") {',
	].join("\n");
	const at = source.indexOf(original);
	if (at < 0 || source.indexOf(original, at + 1) >= 0 || !source.includes("session.owedTrailingIdles--;")) {
		throw new Error("claude-agent-acp session state handling no longer matches AO's idle-debt patch");
	}
	const replacement = [
		'case "session_state_changed": {',
		"                                // AO: drop idle debt that can no longer be paid.",
		"                                const previousState = session.lastSessionState;",
		"                                session.lastSessionState = message.state;",
		'                                if (message.state === "running" && previousState !== "running") {',
		"                                    session.owedTrailingIdles = 0;",
		"                                }",
		'                                if (message.state === "idle") {',
	].join("\n");
	writeFileSync(adapterPath, source.slice(0, at) + replacement + source.slice(at + original.length));
	return true;
}

/**
 * Settle steered turns the way upstream claude-agent-acp#1166 does.
 *
 * A steer aborts the running cycle and runs the steered message as a second
 * cycle, so 0.70 parks a steered turn's results and settles it at an idle. An
 * owed idle can absorb that idle (the "Working forever" stall), or the turn
 * waits for an echo the CLI never replays. #1166 settles the turn at a result
 * that names the steer in user_message_uuid(s). That result still owes its
 * trailing idle. Unstamped results settle at the first idle after a result
 * that followed the steered echo (`steeredAwaitingResult`), ahead of idle
 * debt. AO adds one rule: a result that names a steer answers it, whatever its
 * origin. Claude Code folds a steer sent during a task-notification cycle into
 * that cycle's result. Drop this patch when AO moves to claude-agent-acp
 * 0.86 or later.
 */
export function patchClaudeSteerSettlement(adapterPath) {
	let source = readFileSync(adapterPath, "utf8");
	if (source.includes("// AO: port of claude-agent-acp#1166.")) return false;
	const patches = [
		[
			"function isSteering(turn) {\n    return turn != null && turn.steeredEchoes !== undefined && !turn.settled;\n}",
			[
				"function isSteering(turn) {",
				"    return turn != null && turn.steeredEchoes !== undefined && !turn.settled;",
				"}",
				"// AO: port of claude-agent-acp#1166.",
				"function isSteeredSettleReady(turn) {",
				"    return isSteering(turn) && turn.steeredEchoes.size === 0 && turn.steeredSettle !== undefined && !turn.steeredAwaitingResult;",
				"}",
				"function leaveSteerLane(turn) {",
				"    turn.steeredEchoes = undefined;",
				"    turn.steeredUuids = undefined;",
				"    turn.steeredAwaitingResult = undefined;",
				"    turn.steeredSettle = undefined;",
				"}",
			].join("\n"),
		],
		[
			"(turnInFlight.steeredEchoes ??= new Set()).add(steeredUuid);",
			"(turnInFlight.steeredEchoes ??= new Set()).add(steeredUuid);\n        (turnInFlight.steeredUuids ??= new Set()).add(steeredUuid);",
		],
		[
			"session.activeTurn.steeredSettle = outcome;",
			"session.activeTurn.steeredSettle = outcome;\n                session.activeTurn.steeredAwaitingResult = false;",
		],
		[
			"session.activeTurn.steeredEchoes.delete(message.uuid);",
			[
				"if (session.activeTurn.steeredEchoes.delete(message.uuid)) {",
				"                                        // The recorded outcome predates the steered cycle.",
				"                                        session.activeTurn.steeredAwaitingResult = true;",
				"                                    }",
			].join("\n"),
		],
		[
			[
				"// Plain Turn so the fields can be cleared below; isSteering",
				"                                        // narrows steeredEchoes to non-optional.",
				"                                        const steered = session.activeTurn;",
				"                                        if (steered.steeredEchoes?.size === 0 && steered.steeredSettle !== undefined) {",
				"                                            // Via the subagent gate, not settleActive: a steered turn",
				"                                            // can also have spawned background subagents, which own it",
				"                                            // from here (settles now if none is live, holds otherwise).",
				"                                            steered.deferredSettle = steered.steeredSettle;",
				"                                            steered.steeredEchoes = undefined;",
				"                                            steered.steeredSettle = undefined;",
				"                                            settleDeferredIfDrained();",
				"                                        }",
			].join("\n"),
			"// AO: the ready lane above settles a steered turn; this one swallows the idle.",
		],
		[
			"else if (session.owedTrailingIdles > 0) {",
			[
				"else if (isSteeredSettleReady(session.activeTurn)) {",
				"                                        // Ahead of idle debt: the outcome is final, and debt",
				"                                        // absorption could swallow the only idle this turn gets.",
				"                                        // Via the subagent gate, not settleActive: a steered turn",
				"                                        // can also have spawned background subagents.",
				"                                        const steered = session.activeTurn;",
				"                                        steered.deferredSettle = steered.steeredSettle;",
				"                                        leaveSteerLane(steered);",
				"                                        settleDeferredIfDrained();",
				"                                    }",
				"                                    else if (session.owedTrailingIdles > 0) {",
			].join("\n"),
		],
		[
			"const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind)",
			[
				"const resultUuids = message.user_message_uuids ??",
				"                            (message.user_message_uuid !== undefined ? [message.user_message_uuid] : []);",
				"                        // AO: a result that names a steer answers it, whatever its origin.",
				"                        const namesSteer = !session.cancelled && resultUuids.some((uuid) =>",
				"                            (session.turnQueue ?? []).some((turn) => isSteering(turn) && turn.steeredUuids?.has(uuid)));",
				"                        const isAutonomousResult = message.origin != null && AUTONOMOUS_RESULT_ORIGINS.has(message.origin.kind) && !namesSteer",
			].join("\n"),
		],
		[
			"recordResultForOrphanCommands();\n                                ensureActiveTurn();",
			[
				"recordResultForOrphanCommands();",
				"                                ensureActiveTurn();",
				"                                // A result naming a steer consumed it: retire its echo and,",
				"                                // with no other steer outstanding, leave the steer lane so",
				"                                // this result settles the turn and owes its trailing idle.",
				"                                const steeredTurn = session.activeTurn;",
				"                                if (!session.cancelled && isSteering(steeredTurn)) {",
				"                                    let answersSteer = false;",
				"                                    for (const uuid of resultUuids) {",
				"                                        steeredTurn.steeredEchoes.delete(uuid);",
				"                                        if (steeredTurn.steeredUuids?.has(uuid)) answersSteer = true;",
				"                                    }",
				"                                    if (answersSteer && steeredTurn.steeredEchoes.size === 0) {",
				"                                        leaveSteerLane(steeredTurn);",
				"                                    }",
				"                                }",
			].join("\n"),
		],
	];
	for (const [original, replacement] of patches) {
		const at = source.indexOf(original);
		if (at < 0 || source.indexOf(original, at + 1) >= 0) {
			throw new Error("claude-agent-acp no longer matches AO's steer settlement patch");
		}
		source = source.slice(0, at) + replacement + source.slice(at + original.length);
	}
	writeFileSync(adapterPath, source);
	return true;
}

/**
 * Make "Always Allow" cover more than the one call it was pressed on.
 *
 * claude-agent-acp 0.70 answers "Always Allow" with the rule Claude Code itself
 * suggests, and for two common shapes that rule is a single exact call:
 *
 * - An interpreter run that starts with a flag or names a script (`node -e
 *   "..."`, `python -c "..."`, `python script.py`) gets the whole command line,
 *   so the next one with different code or arguments asks again.
 * - An MCP tool gets only that tool, so every sibling tool of the same server
 *   asks again.
 *
 * Commands with a subcommand (`git add *`, `npm run *`) already get a class
 * rule, and file edits switch the session to accept-edits; both are left alone.
 *
 * For the two shapes above AO adds an explicit, named choice and changes no
 * existing id. `allow_always` (what `ao session approvals resolve --decision
 * allow_always` sends) stays Claude Code's own narrow rule. An interpreter run
 * gains `allow_always_class` for the command kind (`node -e *`), offered only
 * for a short allowlist of interpreters: a program that deletes, moves data or
 * runs other commands (`rm -rf`, `git --no-pager`, `chmod -R`, `curl`, `npx`,
 * shells) never gets a wildcard from AO. An MCP tool gains
 * `allow_always_server` for `mcp__<server>`, because a server's tools differ in
 * risk. Every rule keeps the destination Claude Code chose (the session's own
 * `.claude/settings.local.json`), and the option names say what is remembered.
 * Setting AO_CLAUDE_EXACT_ALWAYS_ALLOW=1 in the adapter's environment removes
 * the added choices.
 *
 * The anchors are a deliberate upgrade tripwire: if upstream changes this code,
 * packaging fails instead of silently going back to asking again.
 */
export function patchClaudeAlwaysAllowScope(adapterPath) {
	let source = readFileSync(adapterPath, "utf8");
	if (source.includes(CLAUDE_ALWAYS_ALLOW_MARKER)) return false;
	const patches = [
		[
			"function permissionMetadataForAlwaysAllow(suggestions, toolName) {",
			`${CLAUDE_ALWAYS_ALLOW_HELPERS}function permissionMetadataForAlwaysAllow(suggestions, toolName) {`,
		],
		[
			[
				"                    {",
				'                        kind: "allow_always",',
				'                        name: "Always Allow",',
				'                        optionId: "allow_always",',
				"                        _meta: {",
				"                            permission: permissionMetadataForAlwaysAllow(suggestions, toolName),",
				"                        },",
				"                    },",
			].join("\n"),
			[
				"                    ...aoAlwaysAllowOptions(toolName, suggestions).map((choice) => ({",
				'                        kind: "allow_always",',
				"                        name: choice.name,",
				"                        optionId: choice.optionId,",
				"                        _meta: {",
				"                            permission: permissionMetadataForAlwaysAllow(choice.updates, toolName),",
				"                        },",
				"                    })),",
			].join("\n"),
		],
		[
			'(response.outcome.optionId === "allow" || response.outcome.optionId === "allow_always")) {',
			[
				'(response.outcome.optionId === "allow" ||',
				"                    aoAlwaysAllowOptions(toolName, suggestions).some((choice) => choice.optionId === response.outcome.optionId))) {",
			].join("\n"),
		],
		[
			[
				'                if (response.outcome.optionId === "allow_always") {',
				"                    return {",
				'                        behavior: "allow",',
				"                        updatedInput: toolInput,",
				"                        updatedPermissions: suggestions ?? [",
			].join("\n"),
			[
				'                if (response.outcome.optionId !== "allow") {',
				"                    const aoChoice = aoAlwaysAllowOptions(toolName, suggestions).find((choice) => choice.optionId === response.outcome.optionId);",
				"                    return {",
				'                        behavior: "allow",',
				"                        updatedInput: toolInput,",
				"                        updatedPermissions: aoChoice.updates ?? [",
			].join("\n"),
		],
	];
	for (const [original, replacement] of patches) {
		const at = source.indexOf(original);
		if (at < 0 || source.indexOf(original, at + 1) >= 0) {
			throw new Error("claude-agent-acp no longer matches AO's always-allow scope patch");
		}
		source = source.slice(0, at) + replacement + source.slice(at + original.length);
	}
	writeFileSync(adapterPath, source);
	return true;
}

const CLAUDE_ALWAYS_ALLOW_MARKER = "// AO: add always-allow choices where Claude Code's own rule is one exact call.";

// Injected into the adapter as written, so it must be plain self-contained
// JavaScript. It avoids backticks and ${} because this is a template literal.
const CLAUDE_ALWAYS_ALLOW_HELPERS = String.raw`// AO: add always-allow choices where Claude Code's own rule is one exact call.
// The only programs AO offers a command-kind choice for: interpreters and a test
// runner, where "this kind of run" (node -e, python script.py) is what a person
// means. Anything else keeps Claude Code's exact rule and gets no wildcard from
// AO: a program that deletes or moves data (rm, mv, chmod, git), reaches the
// network (curl, wget, ssh), fetches and runs packages (npx) or runs another
// command line (shells, env, sudo, xargs) must never be a standing "any
// arguments" grant that a worker can pick by sending allow_always.
const AO_CLASS_PROGRAMS = new Set(["node", "python", "python3", "py", "pytest"]);
// Shell syntax that makes a command more than one plain invocation, plus the
// characters that would make the quote scan below unreliable.
const AO_SHELL_SYNTAX = ";&|<>(){}$\\" + String.fromCharCode(96, 10, 13);
// The command without its varying arguments, for one plain invocation: the
// program, its leading options, and a script file that follows them. Undefined
// when Claude Code's rule should stand: a compound command, a program outside
// the allowlist above, or a command that has no option or script to hold on to.
function aoBashCommandClass(content) {
    if (typeof content !== "string") return undefined;
    const text = content.trim();
    if (text === "" || text.endsWith("*")) return undefined;
    let quote = "";
    for (const ch of text) {
        if (ch === "$" || ch === "\\" || ch === String.fromCharCode(96)) return undefined;
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (AO_SHELL_SYNTAX.includes(ch)) return undefined;
    }
    if (quote) return undefined;
    const words = text.split(/\s+/);
    if (!/^[A-Za-z][A-Za-z0-9._+-]*$/.test(words[0]) || !AO_CLASS_PROGRAMS.has(words[0].toLowerCase().replace(/\.exe$/, ""))) return undefined;
    let end = 1;
    while (end < words.length && /^--?[A-Za-z][A-Za-z0-9-]*$/.test(words[end])) end++;
    const options = end > 1;
    // A script path (script.js, tests/a.py), not a URL or a bare word.
    const script = end < words.length && /^[A-Za-z0-9_.\/~-]+$/.test(words[end]) && /[./]/.test(words[end]) && !words[end].startsWith("-");
    if (script) end++;
    if (!script && (!options || end === words.length)) return undefined;
    return words.slice(0, end).join(" ");
}
function aoAlwaysAllowLabel(text) {
    return text.length > 48 ? text.slice(0, 45) + "..." : text;
}
// The "always" choices to offer for a permission request. The first one is
// always "allow_always" with Claude Code's own rule, so an existing id never
// means more than it did. updates is what Claude Code applies when a choice is
// picked, and undefined keeps claude-agent-acp's own fallback for that choice.
function aoAlwaysAllowOptions(toolName, suggestions) {
    const stock = [{ optionId: "allow_always", name: "Always Allow", updates: suggestions }];
    if (process.env.AO_CLAUDE_EXACT_ALWAYS_ALLOW === "1") return stock;
    const isAllowRule = (update) => update?.type === "addRules" && update.behavior === "allow" && Array.isArray(update.rules);
    if (typeof toolName === "string" && toolName.startsWith("mcp__")) {
        const [, server, tool] = toolName.split("__");
        if (!server || !tool) return stock;
        const destination = Array.isArray(suggestions) ? suggestions.find(isAllowRule)?.destination : undefined;
        return [
            { optionId: "allow_always", name: "Always allow this tool in this workspace", updates: suggestions },
            {
                optionId: "allow_always_server",
                name: "Always allow all " + aoAlwaysAllowLabel(server) + " tools in this workspace",
                updates: [{ type: "addRules", rules: [{ toolName: "mcp__" + server }], behavior: "allow", destination: destination ?? "session" }],
            },
        ];
    }
    if (toolName !== "Bash" || !Array.isArray(suggestions)) return stock;
    const classes = [];
    const widened = suggestions.map((update) => {
        if (!isAllowRule(update)) return update;
        return {
            ...update,
            rules: update.rules.map((rule) => {
                const prefix = rule?.toolName === "Bash" ? aoBashCommandClass(rule.ruleContent) : undefined;
                if (prefix === undefined) return rule;
                classes.push(prefix);
                return { ...rule, ruleContent: prefix + " *" };
            }),
        };
    });
    if (classes.length === 0) return stock;
    return [
        { optionId: "allow_always", name: "Always allow only this exact command", updates: suggestions },
        { optionId: "allow_always_class", name: "Always allow " + String.fromCharCode(34) + aoAlwaysAllowLabel(classes.join(", ")) + " ..." + String.fromCharCode(34) + " in this workspace", updates: widened },
    ];
}
`;

export function pruneNodeDistribution(nodeRoot) {
	// The Unix archives expose npm/corepack as bin/ symlinks into lib/. Remove
	// the entry points before their targets so packagers never see dangling
	// links. Windows keeps the launchers at the archive root instead.
	for (const name of BIN_BUILD_TOOLS) {
		removeFile(join(nodeRoot, "bin", name));
	}
	for (const name of ROOT_BUILD_TOOLS) {
		removeFile(join(nodeRoot, name));
	}
	for (const name of BUILD_ONLY_CONTENT) {
		rmSync(join(nodeRoot, name), { recursive: true, force: true });
	}
}

function removeFile(path) {
	try {
		// unlink removes a symlink itself even when its target is already absent.
		unlinkSync(path);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}
}

export function archiveExtraction(
	archivePath,
	workDir,
	{ platform = process.platform, systemRoot = process.env.SystemRoot } = {},
) {
	// Windows ships bsdtar as System32\tar.exe and it reads zip. PowerShell's
	// Expand-Archive is the obvious alternative but is bound by MAX_PATH: with
	// LongPathsEnabled=0 and a deep checkout, Node's bundled npm tree exceeds
	// 260 characters and extraction fails without a non-zero exit, so the build
	// only discovers it later, as a missing directory. bsdtar handles the same
	// archive at the same depth.
	if (platform === "win32") {
		if (!systemRoot) throw new Error("SystemRoot is required for Windows archive extraction");
		// Git Bash can put GNU tar ahead of System32 on PATH.
		return { command: win32.join(systemRoot, "System32", "tar.exe"), args: ["-xf", archivePath, "-C", workDir] };
	}
	return { command: "tar", args: ["-xzf", archivePath, "-C", workDir] };
}
